import {
    getBase64EncodedWireTransaction,
    getTransactionDecoder,
    isSolanaError,
    SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
    SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED,
    type Base64EncodedWireTransaction,
} from "@solana/kit";
import {
    Connection,
    Keypair,
    PublicKey,
    Transaction,
    TransactionInstruction,
} from "@solana/web3.js";
import {
    createAssociatedTokenAccountIdempotentInstruction,
    createTransferInstruction,
    getAccount,
    getAssociatedTokenAddressSync,
    TokenAccountNotFoundError,
    TokenInvalidAccountOwnerError,
} from "@solana/spl-token";
import bs58 from "bs58";
import { Prisma, prisma, type Withdrawal } from "@solmarket/database";
import type { WithdrawalDTO, WithdrawalFailure } from "@solmarket/types";
import { ENV } from "../config/config.env";
import { decrypt_secret_key } from "./service.crypto";
import { format_amount, get_rpc } from "./service.wallet";

export interface WithdrawInput {
    userId: string;
    requestId: string;
    /** Recipient wallet public key (base58). Tokens are sent to this owner's
     *  associated USDC token account, creating that ATA on the fly when
     *  it doesn't exist (admin keypair pays the ~0.002 SOL rent). */
    destination: string;
    /** Human-readable USDC amount (e.g. 12.34). Converted internally to the
     *  6-decimal raw unit for the SPL transfer. */
    uiAmount: number;
}

type WithdrawErrorCode =
    | WithdrawalFailure
    | "INVALID_DESTINATION"
    | "AMOUNT_TOO_SMALL"
    | "AMOUNT_INVALID"
    | "SELF_TRANSFER"
    | "REQUEST_CONFLICT";

export class WithdrawError extends Error {
    public readonly code: WithdrawErrorCode;
    constructor(code: WithdrawErrorCode, message: string) {
        super(message);
        this.code = code;
        this.name = "WithdrawError";
    }
}

const USDC_DECIMALS = 6;
const USDC_MULTIPLIER = 10n ** BigInt(USDC_DECIMALS);
const MIN_WITHDRAW_USDC = 1;

const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

interface PreparedWithdrawal {
    transaction: Base64EncodedWireTransaction;
    signature: string;
    genesis_hash: string;
    blockhash_slot: bigint;
    last_valid_block_height: bigint;
}

export function withdrawal_dto(row: Withdrawal): WithdrawalDTO {
    return {
        id: row.id,
        destination: row.destination,
        amount: format_amount(row.amountRaw).uiAmountString,
        status: row.status,
        failureCode: row.failureCode,
        txSignature: row.txSignature,
        genesisHash: row.genesisHash,
        createdAt: row.createdAt.toISOString(),
    };
}

export default class SolanaWithdrawService {
    public async find_withdrawal(
        user_id: string,
        request_id: string,
    ): Promise<WithdrawalDTO | null> {
        const row = await prisma.withdrawal.findUnique({
            where: { userId_requestId: { userId: user_id, requestId: request_id } },
        });
        return row ? withdrawal_dto(row) : null;
    }

    public async withdraw_usdc(input: WithdrawInput): Promise<WithdrawalDTO> {
        const raw_amount = Math.round(input.uiAmount * Number(USDC_MULTIPLIER));
        if (!Number.isSafeInteger(raw_amount) || input.uiAmount <= 0) {
            throw new WithdrawError(
                "AMOUNT_INVALID",
                "withdraw amount must be a valid USDC amount",
            );
        }
        if (input.uiAmount < MIN_WITHDRAW_USDC) {
            throw new WithdrawError(
                "AMOUNT_TOO_SMALL",
                `minimum withdrawal is ${MIN_WITHDRAW_USDC} USDC`,
            );
        }

        let destination_pk: PublicKey;
        try {
            destination_pk = new PublicKey(input.destination);
            if (!PublicKey.isOnCurve(destination_pk.toBytes())) {
                throw new Error("off-curve wallet address");
            }
        } catch {
            throw new WithdrawError(
                "INVALID_DESTINATION",
                "destination is not a valid wallet address",
            );
        }

        const request = { userId: input.userId, requestId: input.requestId };
        const where = { userId_requestId: request };
        const destination = destination_pk.toBase58();
        const amountRaw = BigInt(raw_amount);
        const replay = (row: Withdrawal): WithdrawalDTO => {
            if (row.destination !== destination || row.amountRaw !== amountRaw) {
                throw new WithdrawError(
                    "REQUEST_CONFLICT",
                    "request ID already used for a different withdrawal",
                );
            }
            return withdrawal_dto(row);
        };

        const existing = await prisma.withdrawal.findUnique({ where });
        if (existing) return replay(existing);

        const createdAt = new Date();
        const connection = new Connection(ENV.SERVER_SOLANA_RPC_URL, "confirmed");
        let prepared: PreparedWithdrawal | undefined;
        let failure: WithdrawalFailure | undefined;
        try {
            prepared = await this.prepare(connection, input.userId, destination_pk, amountRaw);
        } catch (err) {
            if (err instanceof WithdrawError) {
                if (err.code === "SELF_TRANSFER") throw err;
                if (
                    err.code === "NO_USDC_ACCOUNT" ||
                    err.code === "INSUFFICIENT_BALANCE" ||
                    err.code === "USER_NO_WALLET"
                ) {
                    failure = err.code;
                }
            }
            if (!failure) {
                console.error("[withdraw] preparation failed", err);
                failure = "PREPARATION_FAILED";
            }
        }

        let row: Withdrawal;
        try {
            row = await prisma.withdrawal.create({
                data: {
                    ...request,
                    destination,
                    amountRaw,
                    createdAt,
                    status: prepared ? "PROCESSING" : "FAILED",
                    failureCode: failure,
                    txSignature: prepared?.signature,
                    genesisHash: prepared?.genesis_hash,
                    blockhashSlot: prepared?.blockhash_slot,
                    lastValidBlockHeight: prepared?.last_valid_block_height,
                },
            });
        } catch (err) {
            if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
                const winner = await prisma.withdrawal.findUnique({ where });
                if (winner) return replay(winner);
            }
            throw err;
        }

        if (prepared) {
            try {
                await get_rpc()
                    .sendTransaction(prepared.transaction, {
                        encoding: "base64",
                        skipPreflight: false,
                        preflightCommitment: "confirmed",
                    })
                    .send();
            } catch (err) {
                if (
                    isSolanaError(
                        err,
                        SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
                    ) &&
                    !isSolanaError(err.cause, SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED)
                ) {
                    await prisma.withdrawal.updateMany({
                        where: { id: row.id, status: "PROCESSING" },
                        data: { status: "FAILED", failureCode: "TRANSACTION_FAILED" },
                    });
                    return withdrawal_dto(await prisma.withdrawal.findUniqueOrThrow({ where }));
                }
                // Other RPC errors leave open the possibility that the transaction landed.
                console.error("[withdraw] submission outcome unknown", row.id, err);
            }
        }

        return withdrawal_dto(row);
    }

    private async prepare(
        connection: Connection,
        user_id: string,
        destination: PublicKey,
        amount_raw: bigint,
    ): Promise<PreparedWithdrawal> {
        const user_keypair = await this.load_custodial_keypair(user_id);
        if (user_keypair.publicKey.equals(destination)) {
            throw new WithdrawError(
                "SELF_TRANSFER",
                "destination matches your own custodial address",
            );
        }
        const fee_payer = this.load_fee_payer_keypair();

        const mint = new PublicKey(ENV.SERVER_USDC_MINT);
        const source_ata = getAssociatedTokenAddressSync(mint, user_keypair.publicKey);
        const dest_ata = getAssociatedTokenAddressSync(mint, destination);

        let source_balance: bigint;
        try {
            const source_account = await getAccount(connection, source_ata);
            source_balance = source_account.amount;
        } catch (err) {
            if (
                err instanceof TokenAccountNotFoundError ||
                err instanceof TokenInvalidAccountOwnerError
            ) {
                throw new WithdrawError("NO_USDC_ACCOUNT", "you have no USDC balance to withdraw");
            }
            throw err;
        }
        if (amount_raw > source_balance) {
            throw new WithdrawError("INSUFFICIENT_BALANCE", "amount exceeds your USDC balance");
        }

        const genesis_hash = await connection.getGenesisHash();
        const { context, value } = await connection.getLatestBlockhashAndContext("confirmed");
        const tx = new Transaction({
            feePayer: fee_payer.publicKey,
            blockhash: value.blockhash,
            lastValidBlockHeight: value.lastValidBlockHeight,
        });
        // Idempotent creation also handles another transfer creating this account first.
        tx.add(
            createAssociatedTokenAccountIdempotentInstruction(
                fee_payer.publicKey,
                dest_ata,
                destination,
                mint,
            ),
            createTransferInstruction(source_ata, dest_ata, user_keypair.publicKey, amount_raw),
            new TransactionInstruction({
                programId: MEMO_PROGRAM,
                keys: [],
                data: Buffer.from(crypto.randomUUID()),
            }),
        );
        tx.sign(fee_payer, user_keypair);
        if (!tx.signature) throw new Error("withdrawal transaction is missing its signature");

        return {
            transaction: getBase64EncodedWireTransaction(
                getTransactionDecoder().decode(tx.serialize()),
            ),
            signature: bs58.encode(tx.signature),
            genesis_hash,
            blockhash_slot: BigInt(context.slot),
            last_valid_block_height: BigInt(value.lastValidBlockHeight),
        };
    }

    private load_fee_payer_keypair(): Keypair {
        const encoded = ENV.SERVER_SOLANA_ADMIN_KEYPAIR;
        if (!encoded) {
            throw new Error(
                "SERVER_SOLANA_ADMIN_KEYPAIR not set — fee_payer is required for withdraw",
            );
        }
        const trimmed = encoded.trim();
        if (trimmed.startsWith("[")) {
            const arr = JSON.parse(trimmed) as number[];
            return Keypair.fromSecretKey(Uint8Array.from(arr));
        }
        return Keypair.fromSecretKey(bs58.decode(trimmed));
    }

    private async load_custodial_keypair(user_id: string): Promise<Keypair> {
        const row = await prisma.user.findUnique({
            where: { id: user_id },
            select: { custodialPublicKey: true, custodialSecretEncrypted: true },
        });
        if (!row?.custodialSecretEncrypted || !row.custodialPublicKey) {
            throw new WithdrawError("USER_NO_WALLET", "user has no custodial wallet");
        }
        const seed = decrypt_secret_key(row.custodialSecretEncrypted);
        const keypair = Keypair.fromSeed(seed);
        if (keypair.publicKey.toBase58() !== row.custodialPublicKey) {
            throw new WithdrawError(
                "USER_NO_WALLET",
                "custodial keypair mismatch — derived pubkey does not match stored pubkey",
            );
        }
        return keypair;
    }
}
