import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";

const LOCK_TTL_MS = 30_000;
const RENEW_EVERY_MS = 10_000;
const RETRY_EVERY_MS = 100;
const DEFAULT_WAIT_MS = 15_000;
/** Work counts as safe only until this much before the lock would expire.
 *  That gap covers the time a spend takes to reach Solana. */
const SAFETY_MARGIN_MS = 5_000;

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

/** The lock was lost while work was running. Nothing was spent after that
 *  point. Extends WalletBusyError so every caller already maps it to a 409. */
export class WalletLockLostError extends WalletBusyError {
    constructor() {
        super();
        this.name = "WalletLockLostError";
        this.message =
            "Your account was busy for too long, so this action was stopped before any money or shares moved. Please try again.";
    }
}

export interface UserLock {
    // eslint-disable-next-line no-unused-vars
    run<T>(user_id: string, work: () => Promise<T>, wait_ms?: number): Promise<T>;
}

interface Holder {
    user_id: string;
    /** Time after which the lock must be treated as gone, even if no renew failed. */
    valid_until: number;
    /** Set when a renew says someone else owns the lock now. */
    lost: boolean;
}

/** Carries "who holds the lock right now" into every await inside the work. */
const holder_scope = new AsyncLocalStorage<Holder>();

/**
 * Call right before any step that moves money or shares. Throws when the
 * current work no longer holds the user's lock, so a stalled trade cannot
 * spend next to a newer one.
 */
export function assert_wallet_lock_held(user_id: string): void {
    const holder = holder_scope.getStore();
    if (!holder || holder.user_id !== user_id || holder.lost || Date.now() >= holder.valid_until) {
        throw new WalletLockLostError();
    }
}

/** For tests only. Runs work as if the user's lock were held. */
export function run_in_wallet_scope<T>(user_id: string, work: () => Promise<T>): Promise<T> {
    return holder_scope.run({ user_id, valid_until: Date.now() + LOCK_TTL_MS, lost: false }, work);
}

/**
 * One-at-a-time lock per user wallet. "Read the balance, subtract the holds,
 * then spend" is only safe when nothing else spends in between, so every
 * path that spends custodial money or shares runs inside this lock and calls
 * assert_wallet_lock_held right before the spend.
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
        const holder: Holder = {
            user_id,
            valid_until: Date.now() + LOCK_TTL_MS - SAFETY_MARGIN_MS,
            lost: false,
        };
        const renewer = setInterval(() => {
            void this.renew(key, token, holder);
        }, RENEW_EVERY_MS);
        try {
            return await holder_scope.run(holder, work);
        } finally {
            clearInterval(renewer);
            // Anything still running after this point must not spend.
            holder.lost = true;
            // If this fails the lock still ends on its own after the TTL.
            await this.redis.eval(RELEASE_SCRIPT, 1, key, token).catch((err) => {
                console.warn("[user-lock] release failed", (err as Error).message);
            });
        }
    }

    /** A good renew moves the safe time forward. A "someone else owns it"
     *  answer ends the safe time now. A failed call changes nothing, so the
     *  safe time runs out on its own. */
    private async renew(key: string, token: string, holder: Holder): Promise<void> {
        try {
            const renewed = Number(await this.redis.eval(RENEW_SCRIPT, 1, key, token, LOCK_TTL_MS));
            if (renewed === 1) {
                holder.valid_until = Date.now() + LOCK_TTL_MS - SAFETY_MARGIN_MS;
            } else {
                holder.lost = true;
            }
        } catch (err) {
            console.warn("[user-lock] renew failed, lock ends on its own", (err as Error).message);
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
