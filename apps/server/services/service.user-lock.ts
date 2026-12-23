import { randomUUID } from "node:crypto";
import type Redis from "ioredis";

const LOCK_TTL_MS = 30_000;
const RENEW_EVERY_MS = 10_000;
const RETRY_EVERY_MS = 100;
const DEFAULT_WAIT_MS = 15_000;

// Only the holder may renew or release, so a lock that timed out and was
// taken by someone else is never touched.
const RENEW_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

export class WalletBusyError extends Error {
    constructor() {
        super("Another trade on your account is still finishing. Please try again in a moment.");
        this.name = "WalletBusyError";
    }
}

export interface UserLock {
    // eslint-disable-next-line no-unused-vars
    run<T>(user_id: string, work: () => Promise<T>, wait_ms?: number): Promise<T>;
}

/**
 * One-at-a-time lock per user wallet. "Read the balance, subtract the holds,
 * then spend" is only safe when nothing else spends in between, so every
 * path that spends custodial money or shares runs inside this lock.
 */
export default class UserLockService implements UserLock {
    private readonly redis: Redis;

    constructor(redis: Redis) {
        this.redis = redis;
    }

    public async run<T>(
        user_id: string,
        work: () => Promise<T>,
        wait_ms: number = DEFAULT_WAIT_MS,
    ): Promise<T> {
        const key = `wallet:lock:${user_id}`;
        const token = randomUUID();
        await this.acquire(key, token, wait_ms);
        const renewer = setInterval(() => {
            this.redis.eval(RENEW_SCRIPT, 1, key, token, LOCK_TTL_MS).catch((err) => {
                console.warn("[user-lock] renew failed", (err as Error).message);
            });
        }, RENEW_EVERY_MS);
        try {
            return await work();
        } finally {
            clearInterval(renewer);
            // If this fails the lock still ends on its own after the TTL.
            await this.redis.eval(RELEASE_SCRIPT, 1, key, token).catch((err) => {
                console.warn("[user-lock] release failed", (err as Error).message);
            });
        }
    }

    private async acquire(key: string, token: string, wait_ms: number): Promise<void> {
        const deadline = Date.now() + wait_ms;
        for (;;) {
            const ok = await this.redis.set(key, token, "PX", LOCK_TTL_MS, "NX");
            if (ok === "OK") return;
            if (Date.now() >= deadline) throw new WalletBusyError();
            await new Promise((resolve) => setTimeout(resolve, RETRY_EVERY_MS));
        }
    }
}
