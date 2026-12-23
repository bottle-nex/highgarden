import {
    Connection,
    Keypair,
    PublicKey,
    SystemProgram,
    Transaction,
    type ParsedInstruction,
} from "@solana/web3.js";
import {
    createAssociatedTokenAccountInstruction,
    createMintToInstruction,
    getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import { prisma, type SolDeposit } from "@solmarket/database";
import { ENV } from "../config/config.env";
import CoinGeckoPriceFeed from "./service.price-feed";

interface Candidate {
    userId: string;
    custodialPublicKey: string;
}

type InFlightStatus = "DETECTED" | "SWEEPING" | "SWEPT";
const IN_FLIGHT: InFlightStatus[] = ["DETECTED", "SWEEPING", "SWEPT"];

/** What the chain says about a transaction from before a restart. */
type TxOutcome =
    | { kind: "landed"; signature: string }
    /** Could still land. Check again on the next tick. */
    | { kind: "pending" }
    /** Can never land, so sending a new one is safe. */
    | { kind: "not_landed" };

/** A transaction is dead 150 blocks after its blockhash. The extra 50
 *  covers RPC nodes that are a little behind each other. */
const TX_EXPIRY_BLOCKS = 200;

const HISTORY_PAGE_SIZE = 1000;

/** Another process moved the row first. It owns the deposit now. */
class DepositTakenError extends Error {}

/** SOL has 9 decimals; USDC has 6. Converting at rate `r¢/SOL`:
 *      micro_usdc = (lamports × r × 10_000) / 1e9
 *  All math in BigInt to avoid float drift on small deposits. */
const LAMPORTS_PER_SOL = BigInt(1_000_000_000);
const USDC_PER_CENT = BigInt(10_000);

/**
 * Periodically scans every user's custodial wallet for inbound SOL, and
 * when it sees a balance above the configured threshold:
 *
 *   1. Writes a `SolDeposit` row in `DETECTED` state.
 *   2. Submits a SystemProgram::transfer that moves SOL custodial → admin
 *      (admin pays the fee, so the entire user balance above the reserve
 *      sweeps). Updates row to `SWEEPING` then `SWEPT`.
 *   3. Mints USDC of equivalent value to the user's USDC ATA (creating
 *      the ATA if it doesn't exist). Admin keypair is the mint authority.
 *      Updates row to `COMPLETED`.
 *   4. On an error before the sweep is signed, flips the row to `FAILED`:
 *      nothing moved, so the SOL is picked up again as a new deposit. On a
 *      later error the row stays in flight, because the transaction may
 *      have landed. The error is saved and a later tick continues the row.
 *
 * Single-flight per tick — if the previous tick is still processing,
 * the new one returns immediately. In-flight rows per user (DETECTED /
 * SWEEPING / SWEPT) prevent a second deposit from being detected for
 * the same user mid-processing; the next tick after completion picks up
 * any additional SOL.
 *
 * Restarts and errors: each tick first finishes in-flight rows that nobody in this
 * process is working on. Each signature is saved BEFORE its transaction is
 * sent, so afterwards we can ask the chain what happened. A sweep or
 * mint is only sent again once the old one can no longer land.
 */
export default class SolDepositPoller {
    private timer: ReturnType<typeof setInterval> | null = null;
    private running = false;
    private connection: Connection | null = null;
    private admin_keypair: Keypair | null = null;
    private warned_disabled = false;
    /** Cached `getMinimumBalanceForRentExemption(0)`. Set lazily because it
     *  requires an RPC roundtrip; the value is a network constant so we
     *  only ever fetch it once per process. */
    private rent_exempt_min_lamports: number | null = null;
    /** Users whose deposit this process is working on right now. */
    private readonly active_users = new Set<string>();
    /** Row + step → block height after which its old tx cannot land. */
    private readonly expiry_heights = new Map<string, number>();

    // eslint-disable-next-line no-unused-vars
    constructor(private readonly price_feed: CoinGeckoPriceFeed) {}

    public start(): void {
        if (this.timer) return;
        if (!ENV.SERVER_DEPOSIT_POLLER_ENABLED) {
            this.warn_disabled_once();
            return;
        }
        if (!ENV.SERVER_SOLANA_ADMIN_KEYPAIR) {
            console.warn(
                "[sol-deposit-poller] SERVER_SOLANA_ADMIN_KEYPAIR not set — cannot sweep / mint, skipping start",
            );
            return;
        }
        void this.tick();
        this.timer = setInterval(() => void this.tick(), ENV.SERVER_DEPOSIT_POLL_INTERVAL_MS);
        console.log(
            `[sol-deposit-poller] started (interval=${ENV.SERVER_DEPOSIT_POLL_INTERVAL_MS}ms reserve=${ENV.SERVER_DEPOSIT_SWEEP_RESERVE_LAMPORTS} lamports)`,
        );
    }

    public stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    /**
     * Manually trigger a single check for one user — used by the "I just
     * deposited, check now" endpoint so users don't have to wait the full
     * poll interval. Safe to call concurrently with the polling loop:
     * it is a no-op if the user already has a deposit being processed.
     */
    public async check_now(user_id: string): Promise<{ detected: boolean }> {
        const row = await prisma.user.findUnique({
            where: { id: user_id },
            select: { id: true, custodialPublicKey: true },
        });
        if (!row?.custodialPublicKey) return { detected: false };
        return this.check_one({ userId: row.id, custodialPublicKey: row.custodialPublicKey });
    }

    /**
     * Single-flight tick. Hands every user with a custodial wallet to
     * `check_one`. Top-level try/catch keeps the timer alive across
     * transient failures (RPC down, etc.).
     */
    private async tick(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            // Before the balance scan: a swept wallet looks empty there.
            await this.resume_unfinished();
            const candidates = await this.list_candidates();
            for (const c of candidates) {
                try {
                    await this.check_one(c);
                } catch (err) {
                    console.error(
                        `[sol-deposit-poller] check failed for ${c.userId}`,
                        (err as Error)?.message ?? err,
                    );
                }
            }
        } catch (err) {
            console.error("[sol-deposit-poller] tick failed", err);
        } finally {
            this.running = false;
        }
    }

    private async list_candidates(): Promise<Candidate[]> {
        const users = await prisma.user.findMany({
            where: { custodialPublicKey: { not: null } },
            select: { id: true, custodialPublicKey: true },
        });
        return users.map((u) => ({
            userId: u.id,
            custodialPublicKey: u.custodialPublicKey!,
        }));
    }

    /**
     * Continues deposits that a restart or an error left in flight. Rows this
     * process is already working on (via `check_now`) are skipped.
     */
    private async resume_unfinished(): Promise<void> {
        const rows = await prisma.solDeposit.findMany({
            where: { status: { in: IN_FLIGHT } },
            orderBy: { createdAt: "asc" },
            select: { id: true, userId: true },
        });
        for (const { id, userId } of rows) {
            if (this.active_users.has(userId)) continue;
            this.active_users.add(userId);
            try {
                // Re-read under the lock: the list may be out of date.
                const row = await prisma.solDeposit.findUnique({ where: { id } });
                if (row) await this.resume_one(row);
            } catch (err) {
                console.error(
                    `[sol-deposit-poller] resume failed for deposit=${id}`,
                    (err as Error)?.message ?? err,
                );
            } finally {
                this.active_users.delete(userId);
            }
        }
    }

    /**
     * Asks the chain how far the deposit got, records that, then runs
     * whatever is left. An RPC error while asking leaves the row as it is,
     * so the next tick tries again.
     */
    private async resume_one(row: SolDeposit): Promise<void> {
        if (row.status === "DETECTED" || row.status === "SWEEPING") {
            const sweep = await this.check_old_tx(row, "sweep");
            if (sweep.kind === "pending") return;
            if (sweep.kind === "landed") {
                row = await this.move_row(row, { status: "SWEPT", sweepTxSig: sweep.signature });
            }
        }
        if (row.status === "SWEPT") {
            const mint = await this.check_old_tx(row, "mint");
            if (mint.kind === "pending") return;
            if (mint.kind === "landed") {
                await this.move_row(row, {
                    status: "COMPLETED",
                    mintTxSig: mint.signature,
                    completedAt: new Date(),
                    error: null,
                });
                return;
            }
        }
        if (row.status === "COMPLETED" || row.status === "FAILED") return;
        if (row.status !== "SWEPT") {
            // The sweep never happened. If the SOL is gone too, it can never
            // succeed, and retrying forever would block new deposits.
            const balance = await this.get_connection().getBalance(
                new PublicKey(row.custodialPubkey),
                "confirmed",
            );
            if (BigInt(balance) < row.solLamports + BigInt(await this.get_effective_reserve())) {
                const reason = "sweep never landed and the wallet no longer holds the SOL";
                await this.move_row(row, { status: "FAILED", error: reason });
                throw new Error(reason);
            }
        }
        console.log(`[sol-deposit-poller] resuming deposit=${row.id} from ${row.status}`);
        await this.run_deposit(row);
    }

    private async check_old_tx(row: SolDeposit, step: "sweep" | "mint"): Promise<TxOutcome> {
        const conn = this.get_connection();
        const key = `${row.id}:${step}`;
        // Read the height BEFORE looking for the tx. The other way round, it
        // could land between the two reads and be called "not landed".
        const finalized_height = await conn.getBlockHeight("finalized");

        const saved_sig = step === "sweep" ? row.sweepTxSig : row.mintTxSig;
        let signature: string | null = null;
        if (saved_sig) {
            const { value } = await conn.getSignatureStatuses([saved_sig], {
                searchTransactionHistory: true,
            });
            const status = value[0];
            if (status && status.confirmationStatus !== "processed") {
                if (status.err) {
                    this.expiry_heights.delete(key);
                    return { kind: "not_landed" };
                }
                signature = saved_sig;
            }
        } else {
            // Rows from older server versions can have a sent tx with no
            // saved signature.
            signature = await this.find_unsaved_tx(row, step);
        }
        if (signature) {
            this.expiry_heights.delete(key);
            return { kind: "landed", signature };
        }

        // The tx was signed before we first saw this row, so it must be dead
        // TX_EXPIRY_BLOCKS after that moment.
        const expiry_height = this.expiry_heights.get(key);
        if (expiry_height === undefined) {
            const height = await conn.getBlockHeight("confirmed");
            this.expiry_heights.set(key, height + TX_EXPIRY_BLOCKS);
            return { kind: "pending" };
        }
        if (finalized_height <= expiry_height) return { kind: "pending" };

        this.expiry_heights.delete(key);
        if (!(await this.rpc_history_covers(row.createdAt))) {
            // "Not found" proves nothing here. Sending again could pay twice.
            const reason = `cannot tell if the ${step} landed: RPC history does not go back far enough`;
            await this.move_row(row, { status: "FAILED", error: reason });
            throw new Error(reason);
        }
        return { kind: "not_landed" };
    }

    /** Finds this row's sweep or mint on chain by its exact accounts and amount. */
    private async find_unsaved_tx(row: SolDeposit, step: "sweep" | "mint"): Promise<string | null> {
        const conn = this.get_connection();
        const custodial = new PublicKey(row.custodialPubkey);
        const mint = new PublicKey(ENV.SERVER_USDC_MINT);
        const ata = getAssociatedTokenAddressSync(mint, custodial);
        const admin = this.get_admin_keypair().publicKey.toBase58();

        const is_match = (ix: ParsedInstruction): boolean => {
            const info = ix.parsed?.info;
            if (step === "sweep") {
                return (
                    ix.program === "system" &&
                    ix.parsed?.type === "transfer" &&
                    info.source === row.custodialPubkey &&
                    info.destination === admin &&
                    BigInt(info.lamports) === row.solLamports
                );
            }
            return (
                ix.program === "spl-token" &&
                ix.parsed?.type === "mintTo" &&
                info.mint === mint.toBase58() &&
                info.account === ata.toBase58() &&
                info.mintAuthority === admin &&
                BigInt(info.amount) === row.usdcMintedRaw
            );
        };

        // One minute of slack for a server clock that runs ahead.
        const since_sec = Math.floor(row.createdAt.getTime() / 1000) - 60;
        let before: string | undefined;
        let page_size: number;
        do {
            const page = await conn.getSignaturesForAddress(
                step === "sweep" ? custodial : ata,
                { before, limit: HISTORY_PAGE_SIZE },
                "confirmed",
            );
            for (const { signature, err, blockTime } of page) {
                if (blockTime && blockTime < since_sec) return null;
                if (err) continue;
                const tx = await conn.getParsedTransaction(signature, {
                    commitment: "confirmed",
                    maxSupportedTransactionVersion: 0,
                });
                if (!tx) throw new Error(`could not load tx ${signature}`);
                const found = tx.transaction.message.instructions.some(
                    (ix) => "parsed" in ix && is_match(ix),
                );
                if (!found) continue;
                // Two deposits can have the same amount. Skip a tx that
                // already belongs to another row.
                const owner = await prisma.solDeposit.findFirst({
                    where: { OR: [{ sweepTxSig: signature }, { mintTxSig: signature }] },
                    select: { id: true },
                });
                if (!owner) return signature;
            }
            page_size = page.length;
            before = page.at(-1)?.signature;
        } while (page_size === HISTORY_PAGE_SIZE);
        return null;
    }

    /** Some RPC nodes delete old blocks. */
    private async rpc_history_covers(date: Date): Promise<boolean> {
        const conn = this.get_connection();
        const first_block = await conn.getFirstAvailableBlock();
        if (first_block === 0) return true;
        const first_time = await conn.getBlockTime(first_block);
        return first_time !== null && first_time * 1000 <= date.getTime();
    }

    /**
     * Read balance → decide if it's a deposit → sweep + mint. Each user
     * is independent; one bad RPC doesn't block the rest of the tick.
     */
    private async check_one(c: Candidate): Promise<{ detected: boolean }> {
        // `check_now` and the tick can run at the same time.
        if (this.active_users.has(c.userId)) return { detected: false };
        this.active_users.add(c.userId);
        try {
            return await this.detect_deposit(c);
        } finally {
            this.active_users.delete(c.userId);
        }
    }

    private async detect_deposit(c: Candidate): Promise<{ detected: boolean }> {
        const conn = this.get_connection();
        const effective_reserve = await this.get_effective_reserve();
        const balance = await conn.getBalance(new PublicKey(c.custodialPublicKey), "confirmed");
        if (balance <= effective_reserve + ENV.SERVER_DEPOSIT_MIN_LAMPORTS) {
            return { detected: false };
        }

        // Cool-off after a recent FAILED row for this user. Without this
        // the poller would keep creating new FAILED rows every tick on a
        // persistent failure (e.g. CoinGecko outage, mint authority bug).
        const recent_failure = await prisma.solDeposit.findFirst({
            where: {
                userId: c.userId,
                status: "FAILED",
                createdAt: { gte: new Date(Date.now() - 5 * 60_000) },
            },
            select: { id: true },
        });
        if (recent_failure) return { detected: false };

        // Don't pick up the same wallet twice while a deposit is mid-flow.
        // Status row gates concurrency at the per-user level so a second
        // tick before completion does nothing.
        const in_flight = await prisma.solDeposit.findFirst({
            where: { userId: c.userId, status: { in: IN_FLIGHT } },
            select: { id: true },
        });
        if (in_flight) return { detected: false };

        const sweepable = balance - effective_reserve;
        await this.process_deposit(c, sweepable);
        return { detected: true };
    }

    /**
     * Sweep reserve must be at least the rent-exempt minimum for a
     * 0-byte system account, otherwise SystemProgram::transfer rejects
     * with "account with insufficient funds for rent" — Solana doesn't
     * allow a system account to exist below rent-exempt minimum.
     */
    private async get_effective_reserve(): Promise<number> {
        return Math.max(
            ENV.SERVER_DEPOSIT_SWEEP_RESERVE_LAMPORTS,
            await this.get_rent_exempt_min(),
        );
    }

    /**
     * Fetches `getMinimumBalanceForRentExemption(0)` once per process and
     * caches it. The value is a network-level constant set per epoch
     * (~890_880 lamports for a 0-byte system account on mainnet/devnet);
     * we never need to refetch within a single boot.
     */
    private async get_rent_exempt_min(): Promise<number> {
        if (this.rent_exempt_min_lamports !== null) {
            return this.rent_exempt_min_lamports;
        }
        const min = await this.get_connection().getMinimumBalanceForRentExemption(0);
        this.rent_exempt_min_lamports = min;
        return min;
    }

    private async process_deposit(c: Candidate, lamports_to_sweep: number): Promise<void> {
        // Lock the rate in BEFORE any on-chain work so a slow CoinGecko
        // round-trip doesn't push us into stale-price territory mid-sweep.
        const rate_cents = await this.price_feed.get_sol_usd_rate_cents();
        const usdc_raw = this.compute_usdc_raw(lamports_to_sweep, rate_cents);

        const row = await prisma.solDeposit.create({
            data: {
                userId: c.userId,
                custodialPubkey: c.custodialPublicKey,
                solLamports: BigInt(lamports_to_sweep),
                solUsdRateCents: rate_cents,
                usdcMintedRaw: usdc_raw,
                status: "DETECTED",
            },
        });
        await this.run_deposit(row);
    }

    /**
     * Runs the steps the row still needs. The caller must know that no
     * earlier transaction for those steps can still land.
     */
    private async run_deposit(row: SolDeposit): Promise<void> {
        try {
            const admin = this.get_admin_keypair();
            if (row.status !== "SWEPT") row = await this.sweep_sol(row, admin);
            row = await this.mint_usdc(row, admin);
            console.log(
                `[sol-deposit-poller] credited user=${row.userId} sol=${row.solLamports} usdc_raw=${row.usdcMintedRaw} sweep=${row.sweepTxSig?.slice(0, 8)} mint=${row.mintTxSig?.slice(0, 8)}`,
            );
        } catch (err) {
            if (err instanceof DepositTakenError) throw err;
            const error = ((err as Error)?.message ?? String(err)).slice(0, 500);
            // Only a row with no saved sweep is safe to give up on. Any other
            // row stays in flight and `resume_unfinished` settles it. `row`
            // may be out of date here, so the database decides.
            const { count } = await prisma.solDeposit.updateMany({
                where: { id: row.id, status: "DETECTED", sweepTxSig: null },
                data: { status: "FAILED", error },
            });
            if (count === 0) {
                await prisma.solDeposit.updateMany({
                    where: { id: row.id, status: { in: IN_FLIGHT } },
                    data: { error },
                });
            }
            throw err;
        }
    }

    /**
     * Updates the row only if nobody changed it since we read it. This stops
     * two server processes from both sending the same step.
     */
    private async move_row(row: SolDeposit, data: Partial<SolDeposit>): Promise<SolDeposit> {
        const { count } = await prisma.solDeposit.updateMany({
            where: {
                id: row.id,
                status: row.status,
                sweepTxSig: row.sweepTxSig,
                mintTxSig: row.mintTxSig,
            },
            data,
        });
        if (count !== 1) throw new DepositTakenError(`deposit ${row.id} was changed elsewhere`);
        return { ...row, ...data };
    }

    /**
     * Signs, saves the signature on the row, sends, then waits for
     * confirmation. Saving comes first so a crash can never leave a sent
     * transaction that we do not know about.
     */
    private async send_recorded(
        row: SolDeposit,
        tx: Transaction,
        signers: [Keypair, ...Keypair[]],
        // eslint-disable-next-line no-unused-vars
        to_data: (signature: string) => Partial<SolDeposit>,
    ): Promise<SolDeposit> {
        const conn = this.get_connection();
        const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
        tx.recentBlockhash = blockhash;
        tx.feePayer = signers[0].publicKey;
        tx.sign(...signers);
        const signature = bs58.encode(tx.signature!);
        const saved = await this.move_row(row, to_data(signature));
        await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
        const { value } = await conn.confirmTransaction(
            { signature, blockhash, lastValidBlockHeight },
            "confirmed",
        );
        if (value.err) throw new Error(`tx ${signature} failed: ${JSON.stringify(value.err)}`);
        return saved;
    }

    /**
     * BigInt math: lamports × rate_cents × 10_000 / 1e9.
     *   - lamports has 9 decimals → SOL
     *   - rate_cents has 2 decimals → USD (rate × 0.01 = USD/SOL)
     *   - 10_000 lifts cents into 6-decimal micro-USDC: cent × 10_000 = micro-USDC
     * Net: micro-USDC == (lamports × rate × 10_000) / 1e9.
     */
    private compute_usdc_raw(lamports: number, rate_cents: number): bigint {
        return (BigInt(lamports) * BigInt(rate_cents) * USDC_PER_CENT) / LAMPORTS_PER_SOL;
    }

    /**
     * Submits a SystemProgram::transfer custodial → admin. Admin pays the
     * tx fee (not the custodial wallet), so we can sweep the entire
     * balance above the configured reserve.
     */
    private async sweep_sol(row: SolDeposit, admin: Keypair): Promise<SolDeposit> {
        const custodial = await this.load_custodial_keypair(row.userId);
        const tx = new Transaction().add(
            SystemProgram.transfer({
                fromPubkey: custodial.publicKey,
                toPubkey: admin.publicKey,
                lamports: row.solLamports,
            }),
        );
        const sent = await this.send_recorded(row, tx, [admin, custodial], (sweepTxSig) => ({
            status: "SWEEPING",
            sweepTxSig,
        }));
        return this.move_row(sent, { status: "SWEPT" });
    }

    /**
     * Mints the row's micro-USDC to the user's associated token account
     * for the configured USDC mint. Creates the ATA in the same tx if
     * it doesn't exist yet. Admin is the mint authority (set during
     * initialize-config) AND the fee payer.
     */
    private async mint_usdc(row: SolDeposit, admin: Keypair): Promise<SolDeposit> {
        const recipient = new PublicKey(row.custodialPubkey);
        const conn = this.get_connection();
        const mint = new PublicKey(ENV.SERVER_USDC_MINT);
        const ata = getAssociatedTokenAddressSync(mint, recipient);

        const tx = new Transaction();
        const ata_info = await conn.getAccountInfo(ata, "confirmed");
        if (!ata_info) {
            tx.add(createAssociatedTokenAccountInstruction(admin.publicKey, ata, recipient, mint));
        }
        tx.add(createMintToInstruction(mint, ata, admin.publicKey, row.usdcMintedRaw));

        const sent = await this.send_recorded(row, tx, [admin], (mintTxSig) => ({ mintTxSig }));
        return this.move_row(sent, { status: "COMPLETED", completedAt: new Date(), error: null });
    }

    private async load_custodial_keypair(user_id: string): Promise<Keypair> {
        const row = await prisma.user.findUnique({
            where: { id: user_id },
            select: { custodialPublicKey: true, custodialSecretEncrypted: true },
        });
        if (!row?.custodialSecretEncrypted || !row.custodialPublicKey) {
            throw new Error(`user ${user_id} has no custodial keypair`);
        }
        // Re-imported here (rather than at module top) so the test path
        // doesn't pull in the crypto module unless deposits are actively
        // being processed.
        const { decrypt_secret_key } = await import("./service.crypto");
        const seed = decrypt_secret_key(row.custodialSecretEncrypted);
        const keypair = Keypair.fromSeed(seed);
        if (keypair.publicKey.toBase58() !== row.custodialPublicKey) {
            throw new Error(
                `custodial keypair mismatch for ${user_id} — derived pubkey does not match stored pubkey`,
            );
        }
        return keypair;
    }

    private get_admin_keypair(): Keypair {
        if (!this.admin_keypair) {
            const encoded = ENV.SERVER_SOLANA_ADMIN_KEYPAIR;
            if (!encoded) throw new Error("SERVER_SOLANA_ADMIN_KEYPAIR not set");
            const trimmed = encoded.trim();
            if (trimmed.startsWith("[")) {
                this.admin_keypair = Keypair.fromSecretKey(
                    Uint8Array.from(JSON.parse(trimmed) as number[]),
                );
            } else {
                this.admin_keypair = Keypair.fromSecretKey(bs58.decode(trimmed));
            }
        }
        return this.admin_keypair;
    }

    private get_connection(): Connection {
        if (!this.connection) {
            this.connection = new Connection(ENV.SERVER_SOLANA_RPC_URL, "confirmed");
        }
        return this.connection;
    }

    private warn_disabled_once(): void {
        if (this.warned_disabled) return;
        this.warned_disabled = true;
        console.warn(
            "[sol-deposit-poller] SERVER_DEPOSIT_POLLER_ENABLED=false — auto-conversion disabled",
        );
    }
}
