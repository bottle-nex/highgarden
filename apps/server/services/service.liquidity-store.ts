import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { LiquidityLedger, type SavedBook } from "./service.limit-matching";

/** The work that reads and changes one token's memory. */
// eslint-disable-next-line no-unused-vars
type LedgerWork<T> = (ledger: LiquidityLedger) => T;

const LOCK_TTL_MS = 5_000;
const RETRY_EVERY_MS = 25;
const DEFAULT_WAIT_MS = 2_000;

const RELEASE_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

export class LiquidityBusyError extends Error {
    constructor() {
        super("The order book is busy right now. Trying again soon.");
        this.name = "LiquidityBusyError";
    }
}

/**
 * Remembers which shares of the public book were already given to a fill.
 * Every server process must use the same memory, or two processes could give
 * the same shares to two fills.
 */
export interface LiquidityStore {
    /* eslint-disable no-unused-vars */
    run<T>(token_id: string, work: (ledger: LiquidityLedger) => T, wait_ms?: number): Promise<T>;
    /* eslint-enable no-unused-vars */
}

/**
 * Keeps the memory in Redis, so it is shared by all server processes and
 * survives a restart. A short lock per token makes "read, change, save" run
 * one at a time, even across processes.
 *
 * The memory has no expiry on purpose. If it expired, shares that an old fill
 * already used would look free again.
 */
export class RedisLiquidityStore implements LiquidityStore {
    private readonly redis: Redis;

    constructor(redis: Redis) {
        this.redis = redis;
    }

    public async run<T>(
        token_id: string,
        work: LedgerWork<T>,
        wait_ms: number = DEFAULT_WAIT_MS,
    ): Promise<T> {
        const lock_key = `limit:liquidity:lock:${token_id}`;
        const data_key = `limit:liquidity:${token_id}`;
        const token = randomUUID();
        await this.acquire(lock_key, token, wait_ms);
        try {
            const raw = await this.redis.get(data_key);
            const ledger = new LiquidityLedger();
            if (raw) ledger.import_token(token_id, JSON.parse(raw) as SavedBook);
            const result = work(ledger);
            // If this save fails the error reaches the caller, so no fill starts
            // on shares that were not recorded.
            await this.redis.set(data_key, JSON.stringify(ledger.export_token(token_id)));
            return result;
        } finally {
            await this.redis.eval(RELEASE_SCRIPT, 1, lock_key, token).catch((err) => {
                console.warn("[limit-orders] liquidity unlock failed", (err as Error).message);
            });
        }
    }

    private async acquire(key: string, token: string, wait_ms: number): Promise<void> {
        const deadline = Date.now() + wait_ms;
        for (;;) {
            const ok = await this.redis.set(key, token, "PX", LOCK_TTL_MS, "NX");
            if (ok === "OK") return;
            if (Date.now() >= deadline) throw new LiquidityBusyError();
            await new Promise((resolve) => setTimeout(resolve, RETRY_EVERY_MS));
        }
    }
}

/** Same rules, kept in one process's memory. Used by tests. */
export class MemoryLiquidityStore implements LiquidityStore {
    private readonly ledger = new LiquidityLedger();

    public async run<T>(token_id: string, work: LedgerWork<T>): Promise<T> {
        void token_id;
        return work(this.ledger);
    }
}
