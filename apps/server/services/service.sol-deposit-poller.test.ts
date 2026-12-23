import { beforeEach, expect, mock, test } from "bun:test";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";

const RENT = 890_880;
const LAMPORTS = 1_000_000_000;
const RATE_CENTS = 14_000;
const USDC_RAW = BigInt(140_000_000);

const admin = Keypair.generate();
const custodial = Keypair.generate();
const mint = Keypair.generate().publicKey;
const ata = getAssociatedTokenAddressSync(mint, custodial.publicKey);

type Row = Record<string, any>;
let rows: Row[] = [];

function matches(row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, want]) => {
        if (key === "OR") return (want as Row[]).some((w) => matches(row, w));
        if (want && typeof want === "object" && "in" in want) return want.in.includes(row[key]);
        if (want && typeof want === "object" && "gte" in want) return row[key] >= want.gte;
        return row[key] === want;
    });
}

const update_many = async ({ where, data }: Row) => {
    const hit = rows.filter((r) => matches(r, where));
    for (const r of hit) Object.assign(r, data);
    return { count: hit.length };
};

mock.module("@solmarket/database", () => ({
    prisma: {
        user: {
            findMany: async () => [
                { id: "u1", custodialPublicKey: custodial.publicKey.toBase58() },
            ],
            findUnique: async () => ({
                id: "u1",
                custodialPublicKey: custodial.publicKey.toBase58(),
            }),
        },
        solDeposit: {
            findFirst: async ({ where }: Row) => rows.find((r) => matches(r, where)) ?? null,
            findUnique: async ({ where }: Row) => {
                const row = rows.find((r) => matches(r, where));
                return row ? { ...row } : null;
            },
            findMany: async ({ where }: Row) =>
                rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
            create: async ({ data }: Row) => {
                const row = make_row({ id: `new-${rows.length}`, ...data });
                rows.push(row);
                return { ...row };
            },
            update: async (args: Row) => update_many(args),
            updateMany: update_many,
        },
    },
}));

mock.module("../config/config.env", () => ({
    ENV: {
        SERVER_DEPOSIT_SWEEP_RESERVE_LAMPORTS: 10_000,
        SERVER_DEPOSIT_MIN_LAMPORTS: 100_000,
        SERVER_USDC_MINT: mint.toBase58(),
        SERVER_SOLANA_ADMIN_KEYPAIR: bs58.encode(admin.secretKey),
    },
}));

const { default: SolDepositPoller } = await import("./service.sol-deposit-poller");

function make_row(over: Row): Row {
    return {
        id: "d1",
        userId: "u1",
        custodialPubkey: custodial.publicKey.toBase58(),
        solLamports: BigInt(LAMPORTS),
        solUsdRateCents: RATE_CENTS,
        usdcMintedRaw: USDC_RAW,
        sweepTxSig: null,
        mintTxSig: null,
        status: "DETECTED",
        error: null,
        // Old enough that the 5 minute cool-off never hides a result.
        createdAt: new Date(Date.now() - 3_600_000),
        completedAt: null,
        ...over,
    };
}

/** In-memory chain: every sent tx lands at once and moves the balance. */
class FakeChain {
    height = 1_000;
    balance = RENT;
    first_block = 0;
    first_block_time = 0;
    rpc_down = false;
    /** These methods throw once, like a short RPC outage. */
    fail_once = new Set<string>();
    /** Runs just before a tx is accepted. Throw to simulate a crash. */
    // eslint-disable-next-line no-unused-vars
    before_send: (kind: "sweep" | "mint", sig: string) => void | Promise<void> = () => {};
    landed = new Map<string, { err: unknown }>();
    history: Array<{ address: string; signature: string; instruction: Row }> = [];
    sent = { sweep: 0, mint: 0 };

    private maybe_fail(method: string) {
        if (this.fail_once.delete(method)) throw new Error(`${method} timed out`);
    }
    async getMinimumBalanceForRentExemption() {
        return RENT;
    }
    async getBalance() {
        return this.balance;
    }
    async getAccountInfo() {
        this.maybe_fail("getAccountInfo");
        return {};
    }
    async getLatestBlockhash() {
        this.maybe_fail("getLatestBlockhash");
        return {
            blockhash: Keypair.generate().publicKey.toBase58(),
            lastValidBlockHeight: this.height + 150,
        };
    }
    async getBlockHeight() {
        if (this.rpc_down) throw new Error("rpc down");
        return this.height;
    }
    async getFirstAvailableBlock() {
        return this.first_block;
    }
    async getBlockTime() {
        return this.first_block_time;
    }
    async getSignatureStatuses(sigs: string[]) {
        return {
            value: sigs.map((s) => {
                const tx = this.landed.get(s);
                return tx ? { err: tx.err, confirmationStatus: "finalized" } : null;
            }),
        };
    }
    async getSignaturesForAddress(address: { toBase58(): string }, opts: Row = {}) {
        if (opts.before) return [];
        return this.history
            .filter((h) => h.address === address.toBase58())
            .map((h) => ({
                signature: h.signature,
                err: null,
                blockTime: Math.floor(Date.now() / 1000) - 60,
            }));
    }
    async getParsedTransaction(signature: string) {
        const hit = this.history.find((h) => h.signature === signature);
        return hit ? { transaction: { message: { instructions: [hit.instruction] } } } : null;
    }
    async sendRawTransaction(raw: Uint8Array) {
        const tx = Transaction.from(raw);
        const sig = bs58.encode(tx.signature!);
        const is_sweep = tx.instructions[0]!.programId.equals(SystemProgram.programId);
        const kind = is_sweep ? "sweep" : "mint";
        await this.before_send(kind, sig);
        this.sent[kind]++;
        if (is_sweep) this.balance -= Number(tx.instructions[0]!.data.readBigUInt64LE(4));
        this.landed.set(sig, { err: null });
        return sig;
    }
    async confirmTransaction() {
        this.maybe_fail("confirmTransaction");
        return { value: { err: null } };
    }
}

let chain: FakeChain;
let poller: any;

/** A new poller has empty memory, same as a server restart. */
function boot(): any {
    const p: any = new SolDepositPoller({
        get_sol_usd_rate_cents: async () => RATE_CENTS,
    } as any);
    p.connection = chain;
    p.load_custodial_keypair = async () => custodial;
    return p;
}

async function tick_until_expired(): Promise<void> {
    await poller.tick();
    chain.height += 1_000;
    await poller.tick();
}

beforeEach(() => {
    rows = [];
    chain = new FakeChain();
    poller = boot();
});

test("SWEEPING: sweep landed before the restart, so only the mint runs", async () => {
    chain.landed.set("sweep-sig", { err: null });
    rows.push(make_row({ status: "SWEEPING", sweepTxSig: "sweep-sig" }));
    await tick_until_expired();
    expect(rows[0]).toMatchObject({ status: "COMPLETED", sweepTxSig: "sweep-sig" });
    expect(chain.sent).toEqual({ sweep: 0, mint: 1 });
});

test("SWEEPING: an unknown sweep is sent again only after it has expired", async () => {
    chain.balance = RENT + LAMPORTS;
    rows.push(make_row({ status: "SWEEPING", sweepTxSig: "lost-sig" }));
    await poller.tick();
    await poller.tick();
    expect(chain.sent.sweep).toBe(0);
    expect(rows[0]!.status).toBe("SWEEPING");
    chain.height += 1_000;
    await poller.tick();
    expect(rows[0]!.status).toBe("COMPLETED");
    expect(rows).toHaveLength(1);
    expect(chain.sent).toEqual({ sweep: 1, mint: 1 });
});

test("DETECTED: nothing was sent, so sweep and mint both run once", async () => {
    chain.balance = RENT + LAMPORTS;
    rows.push(make_row({}));
    await tick_until_expired();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("COMPLETED");
    expect(chain.sent).toEqual({ sweep: 1, mint: 1 });
});

test("DETECTED: a sweep sent by the old code is found on chain", async () => {
    chain.landed.set("old-sweep", { err: null });
    chain.history.push({
        address: custodial.publicKey.toBase58(),
        signature: "old-sweep",
        instruction: {
            program: "system",
            parsed: {
                type: "transfer",
                info: {
                    source: custodial.publicKey.toBase58(),
                    destination: admin.publicKey.toBase58(),
                    lamports: LAMPORTS,
                },
            },
        },
    });
    rows.push(make_row({}));
    await tick_until_expired();
    expect(rows[0]).toMatchObject({ status: "COMPLETED", sweepTxSig: "old-sweep" });
    expect(chain.sent).toEqual({ sweep: 0, mint: 1 });
});

test("SWEPT: a mint sent by the old code is found, so the user is not paid twice", async () => {
    chain.history.push({
        address: ata.toBase58(),
        signature: "old-mint",
        instruction: {
            program: "spl-token",
            parsed: {
                type: "mintTo",
                info: {
                    mint: mint.toBase58(),
                    account: ata.toBase58(),
                    mintAuthority: admin.publicKey.toBase58(),
                    amount: USDC_RAW.toString(),
                },
            },
        },
    });
    rows.push(make_row({ status: "SWEPT", sweepTxSig: "s" }));
    await tick_until_expired();
    expect(rows[0]).toMatchObject({ status: "COMPLETED", mintTxSig: "old-mint" });
    expect(chain.sent.mint).toBe(0);
});

test("SWEPT: a saved mint signature that landed is not minted again", async () => {
    chain.landed.set("mint-sig", { err: null });
    rows.push(make_row({ status: "SWEPT", sweepTxSig: "s", mintTxSig: "mint-sig" }));
    await tick_until_expired();
    expect(rows[0]!.status).toBe("COMPLETED");
    expect(chain.sent.mint).toBe(0);
});

test("SWEPT: no mint on chain, so it is minted once", async () => {
    rows.push(make_row({ status: "SWEPT", sweepTxSig: "s" }));
    await tick_until_expired();
    await poller.tick();
    expect(rows[0]!.status).toBe("COMPLETED");
    expect(chain.sent.mint).toBe(1);
});

test("new SOL is converted after the unfinished deposit is done", async () => {
    chain.landed.set("sweep-sig", { err: null });
    chain.balance = RENT + 2 * LAMPORTS;
    rows.push(make_row({ status: "SWEEPING", sweepTxSig: "sweep-sig" }));
    await tick_until_expired();
    expect(rows.map((r) => r.status)).toEqual(["COMPLETED", "COMPLETED"]);
    expect(rows[1]!.solLamports).toBe(BigInt(2 * LAMPORTS));
});

test("signatures are saved before each transaction is sent", async () => {
    chain.balance = RENT + LAMPORTS;
    const saved: unknown[] = [];
    chain.before_send = (kind, sig) => {
        saved.push(rows[0]![kind === "sweep" ? "sweepTxSig" : "mintTxSig"] === sig);
    };
    await poller.tick();
    expect(saved).toEqual([true, true]);
    expect(rows[0]!.status).toBe("COMPLETED");
});

test("an RPC error while checking leaves the deposit for the next tick", async () => {
    chain.rpc_down = true;
    rows.push(make_row({ status: "SWEPT", sweepTxSig: "s" }));
    await poller.tick();
    expect(rows[0]!.status).toBe("SWEPT");
    chain.rpc_down = false;
    await tick_until_expired();
    expect(rows[0]!.status).toBe("COMPLETED");
});

test("missing chain history means FAILED, never a guess", async () => {
    chain.first_block = 5;
    chain.first_block_time = Math.floor(Date.now() / 1000) - 60;
    rows.push(make_row({ status: "SWEPT", sweepTxSig: "s" }));
    await tick_until_expired();
    expect(rows[0]!.status).toBe("FAILED");
    expect(rows[0]!.error).toContain("history");
    expect(chain.sent.mint).toBe(0);
});

test("a tick does not touch a deposit that check_now is still working on", async () => {
    chain.balance = RENT + LAMPORTS;
    let release!: () => void;
    let reached!: () => void;
    const at_send = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (release = r));
    chain.before_send = async (kind) => {
        if (kind !== "sweep") return;
        reached();
        await gate;
    };
    const manual = poller.check_now("u1");
    await at_send;
    await tick_until_expired();
    release();
    expect(await manual).toEqual({ detected: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("COMPLETED");
    expect(chain.sent).toEqual({ sweep: 1, mint: 1 });
});

test("RPC error while waiting for the sweep: the user still gets USDC, one sweep", async () => {
    chain.balance = RENT + LAMPORTS;
    chain.fail_once.add("confirmTransaction");
    await poller.tick();
    expect(rows[0]!.status).toBe("SWEEPING");
    expect(rows[0]!.error).toContain("timed out");
    poller = boot();
    await tick_until_expired();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "COMPLETED", error: null });
    expect(chain.sent).toEqual({ sweep: 1, mint: 1 });
});

test("RPC error while preparing the mint: it is minted later, without a restart", async () => {
    chain.balance = RENT + LAMPORTS;
    chain.fail_once.add("getAccountInfo");
    await poller.tick();
    expect(rows[0]!.status).toBe("SWEPT");
    await tick_until_expired();
    expect(rows[0]!.status).toBe("COMPLETED");
    expect(chain.sent).toEqual({ sweep: 1, mint: 1 });
});

test("RPC error while waiting for the mint: the user is not paid twice", async () => {
    rows.push(make_row({ status: "SWEPT", sweepTxSig: "s" }));
    chain.fail_once.add("confirmTransaction");
    await tick_until_expired();
    expect(rows[0]!.status).toBe("SWEPT");
    await tick_until_expired();
    expect(rows[0]!.status).toBe("COMPLETED");
    expect(chain.sent.mint).toBe(1);
});

test("an error before anything was sent is FAILED, the SOL is still in the wallet", async () => {
    chain.balance = RENT + LAMPORTS;
    chain.fail_once.add("getLatestBlockhash");
    await poller.tick();
    expect(rows[0]).toMatchObject({ status: "FAILED", sweepTxSig: null });
    expect(chain.sent).toEqual({ sweep: 0, mint: 0 });
});

test("a sweep that never landed is FAILED when the SOL is gone, so the user is not blocked", async () => {
    rows.push(make_row({ status: "SWEEPING", sweepTxSig: "lost-sig" }));
    await tick_until_expired();
    expect(rows[0]!.status).toBe("FAILED");
    expect(chain.sent.sweep).toBe(0);
    chain.balance = RENT + LAMPORTS;
    await poller.tick();
    expect(rows[1]!.status).toBe("COMPLETED");
});
