import {
    Connection,
    Keypair,
    PublicKey,
    Transaction,
    TransactionInstruction,
} from "@solana/web3.js";
import {
    createAssociatedTokenAccountInstruction,
    createTransferInstruction,
    getAccount,
    getAssociatedTokenAddressSync,
    TokenAccountNotFoundError,
    TokenInvalidAccountOwnerError,
} from "@solana/spl-token";
import bs58 from "bs58";
import { prisma } from "@solmarket/database";
import type { UsdcWithdrawal } from "@solmarket/database";
import type { WithdrawalDTO } from "@solmarket/types";
import { ENV } from "../config/config.env";
import { decrypt_secret_key } from "./service.crypto";

export interface WithdrawInput {
    userId: string;
    /** Recipient wallet public key (base58). Tokens are sent to this owner's
     *  associated USDC token account, creating that ATA on the fly when
     *  it doesn't exist (admin keypair pays the ~0.002 SOL rent). */
    destination: string;
    /** Human-readable USDC amount (e.g. 12.34). Converted internally to the
     *  6-decimal raw unit for the SPL transfer. */
    uiAmount: number;
}

export interface WithdrawResult extends WithdrawalDTO {
    uiAmount: number;
    createdRecipientAta: boolean;
}

export type WithdrawErrorCode =
    | "USER_NO_WALLET"
    | "INVALID_DESTINATION"
    | "INSUFFICIENT_BALANCE"
    | "AMOUNT_TOO_SMALL"
    | "AMOUNT_INVALID"
    | "SELF_TRANSFER"
    | "NO_USDC_ACCOUNT"
    | "RPC_FAILED";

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

const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const PUBLIC_NETWORKS: Readonly<Record<string, WithdrawalDTO["network"]>> = {
    "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d": "mainnet-beta",
    EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: "devnet",
    "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY": "testnet",
};

export default class SolanaWithdrawService {
    public async list_withdrawals(user_id: string): Promise<WithdrawalDTO[]> {
        const rows = await prisma.usdcWithdrawal.findMany({
            where: { userId: user_id },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        });
        return rows.map(SolanaWithdrawService.to_dto);
    }

    public async withdraw_usdc(input: WithdrawInput): Promise<WithdrawResult> {
        const created_at = new Date();
        const raw_amount = Math.round(input.uiAmount * Number(USDC_MULTIPLIER));
        if (!Number.isSafeInteger(raw_amount) || input.uiAmount <= 0) {
            throw new WithdrawError(
                "AMOUNT_INVALID",
                "withdraw amount must be a positive USDC amount",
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
        } catch {
            throw new WithdrawError(
                "INVALID_DESTINATION",
                "destination is not a valid Solana address",
            );
        }

        const attempt = {
            id: crypto.randomUUID(),
            userId: input.userId,
            destination: destination_pk.toBase58(),
            amountRaw: BigInt(raw_amount),
            createdAt: created_at,
        };
        const connection = new Connection(ENV.SERVER_SOLANA_RPC_URL, "confirmed");
        let prepared: Awaited<ReturnType<SolanaWithdrawService["prepare"]>>;
        try {
            prepared = await this.prepare(connection, destination_pk, attempt);
        } catch (err) {
            if (err instanceof WithdrawError && err.code === "SELF_TRANSFER") throw err;
            await prisma.usdcWithdrawal.create({ data: { ...attempt, status: "FAILED" } });
            if (err instanceof WithdrawError) throw err;
            console.error("[withdraw] preparation failed", err);
            throw new WithdrawError("RPC_FAILED", "the withdrawal could not be prepared");
        }

        const { raw_tx, signature, blockhash, signing_slot, genesis_hash, needs_create } = prepared;
        const row = await prisma.usdcWithdrawal.create({
            data: {
                ...attempt,
                txSignature: signature,
                genesisHash: genesis_hash,
                signingSlot: BigInt(signing_slot),
                lastValidBlockHeight: BigInt(blockhash.lastValidBlockHeight),
            },
        });

        let status = row.status;
        try {
            await connection.sendRawTransaction(raw_tx, {
                skipPreflight: false,
                preflightCommitment: "confirmed",
            });
            const confirm = await connection.confirmTransaction(
                { signature, ...blockhash },
                "finalized",
            );
            status = confirm.value.err ? "FAILED" : "COMPLETED";
        } catch (err) {
            // The RPC can lose the reply after broadcasting. Reconciliation
            // checks the persisted signature without sending another transfer.
            console.error("[withdraw] submission outcome unknown", signature, err);
        }

        if (status !== row.status) {
            const updated = await prisma.usdcWithdrawal.updateMany({
                where: { id: row.id, status: "PROCESSING" },
                data: { status },
            });
            if (updated.count === 0) {
                status = (await prisma.usdcWithdrawal.findUniqueOrThrow({ where: { id: row.id } }))
                    .status;
            }
        }
        return {
            ...SolanaWithdrawService.to_dto({ ...row, status }),
            uiAmount: raw_amount / Number(USDC_MULTIPLIER),
            createdRecipientAta: status === "COMPLETED" && needs_create,
        };
    }

    private static to_dto(row: UsdcWithdrawal): WithdrawalDTO {
        const whole = row.amountRaw / USDC_MULTIPLIER;
        const fraction = (row.amountRaw % USDC_MULTIPLIER).toString().padStart(USDC_DECIMALS, "0");
        return {
            id: row.id,
            destination: row.destination,
            amount: `${whole}.${fraction}`,
            status: row.status,
            txSignature: row.txSignature,
            network: row.genesisHash ? (PUBLIC_NETWORKS[row.genesisHash] ?? "custom") : null,
            createdAt: row.createdAt.toISOString(),
        };
    }

    private async prepare(
        connection: Connection,
        destination_pk: PublicKey,
        attempt: { id: string; userId: string; amountRaw: bigint },
    ) {
        const user_keypair = await this.load_custodial_keypair(attempt.userId);

        if (user_keypair.publicKey.equals(destination_pk)) {
            throw new WithdrawError(
                "SELF_TRANSFER",
                "destination matches your own custodial address",
            );
        }

        const fee_payer = this.load_fee_payer_keypair();
        const usdc_mint = new PublicKey(ENV.SERVER_USDC_MINT);
        const source_ata = getAssociatedTokenAddressSync(usdc_mint, user_keypair.publicKey);
        const dest_ata = getAssociatedTokenAddressSync(usdc_mint, destination_pk);

        // Pull the on-chain USDC balance for the gating check. Doing the
        // gate gives the client a clean error before preparing a transaction.
        // The SPL transfer also enforces the balance at execution time.
        let source_balance: bigint;
        try {
            const source_account = await getAccount(connection, source_ata);
            source_balance = source_account.amount;
        } catch (e) {
            if (
                e instanceof TokenAccountNotFoundError ||
                e instanceof TokenInvalidAccountOwnerError
            ) {
                throw new WithdrawError("NO_USDC_ACCOUNT", "you have no USDC balance to withdraw");
            }
            throw new WithdrawError("RPC_FAILED", "couldn't read your USDC balance from chain");
        }

        if (attempt.amountRaw > source_balance) {
            throw new WithdrawError("INSUFFICIENT_BALANCE", "amount exceeds your USDC balance");
        }

        // Destination's USDC ATA may not exist yet (most common case for
        // first-time recipients on a fresh address). We prepend the ATA
        // creation instruction with the admin keypair as payer — the rent
        // (~0.002 SOL) is absorbed by the platform, not the user.
        const dest_info = await connection.getAccountInfo(dest_ata);
        const needs_create = dest_info === null;

        const tx = new Transaction();
        if (needs_create) {
            tx.add(
                createAssociatedTokenAccountInstruction(
                    fee_payer.publicKey,
                    dest_ata,
                    destination_pk,
                    usdc_mint,
                ),
            );
        }
        tx.add(
            createTransferInstruction(
                source_ata,
                dest_ata,
                user_keypair.publicKey,
                attempt.amountRaw,
            ),
            // Identical withdrawals in the same block still need distinct signatures.
            new TransactionInstruction({
                programId: MEMO_PROGRAM_ID,
                keys: [],
                data: Buffer.from(attempt.id),
            }),
        );

        const [{ context, value: blockhash }, genesis_hash] = await Promise.all([
            connection.getLatestBlockhashAndContext("finalized"),
            connection.getGenesisHash(),
        ]);
        tx.recentBlockhash = blockhash.blockhash;
        tx.feePayer = fee_payer.publicKey;
        tx.sign(fee_payer, user_keypair);
        const raw_tx = tx.serialize();
        if (!tx.signature) throw new Error("withdrawal transaction was not signed");

        return {
            raw_tx,
            signature: bs58.encode(tx.signature),
            blockhash,
            signing_slot: context.slot,
            genesis_hash,
            needs_create,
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
