import { randomBytes } from "node:crypto";
import type { LimitOrderCloseReason } from "@solmarket/database";
import type { OrderUpdatePayload } from "@solmarket/types";
import type { TopOfBook } from "./service.book-cache";
import {
    book_side_for,
    is_inside_limit,
    plan_fill,
    type BookSide,
    type LiquidityLedger,
    type FillPlan,
    type RawBook,
    type TakenLevel,
} from "./service.limit-matching";
import { LiquidityBusyError, type LiquidityStore } from "./service.liquidity-store";
import type LimitOrderStore from "./service.limit-order-store";
import type { UndecidedFill, WaitingOrder } from "./service.limit-order-store";
import { to_order_dto, type OrderWithMarket, type WaitReason } from "./service.limit-order-view";
import { TradeError, type TradeErrorCode } from "./service.trade-errors";
import type { LimitFill } from "./service.trade-orchestrator";
import { WalletBusyError, assert_wallet_lock_held, type UserLock } from "./service.user-lock";

const TICK_MS = 1_000;
/** Shortest time between two direct book reads of one token. */
const READ_GAP_REACHED_MS = 750;
/** The price is reached but there was nothing left for us last time. */
const READ_GAP_EMPTY_MS = 3_000;
/** No live feed for this token at all: read the book ourselves. */
const READ_GAP_NO_FEED_MS = 3_000;
/** Feed is quiet. Usually just a calm market, so only check now and then. */
const READ_GAP_QUIET_MS = 15_000;
const FEED_QUIET_AFTER_MS = 10_000;
/** Upper bound on direct book reads per tick, to stay polite to Polymarket. */
const MAX_READS_PER_TICK = 25;
/** A price older than this is not used to start a fill. */
const MAX_PLAN_AGE_MS = 5_000;
const BLOCKED_COOLDOWN_MS = 5_000;
const LOCK_WAIT_MS = 4_000;
/** Giving shares back must get through, or they stay marked as used (safe, but
 *  it under-fills). So it waits longer than a normal read does. */
const GIVE_BACK_WAIT_MS = 5_000;

/** A fill that was planned and marked as started, before its lock is taken. */
interface StartedFill {
    order: WaitingOrder;
    plan: FillPlan;
}

export type FillWithQuote = LimitFill & { nonceHex: string; expiresAtUnix: number };

/** Everything that touches Solana. Swapped for a fake in tests. */
export interface FillExecutor {
    /* eslint-disable no-unused-vars */
    check_limit_fill(fill: LimitFill): Promise<void>;
    submit_limit_fill(fill: FillWithQuote): Promise<{ txSig: string }>;
    find_limit_fill_outcome(
        fill: FillWithQuote,
    ): Promise<{ kind: "landed"; txSig: string } | { kind: "never" } | { kind: "undecided" }>;
    /* eslint-enable no-unused-vars */
}

/** Live prices. `follow` starts the feed for a token, `unfollow` stops it. */
export interface PriceFeed {
    /* eslint-disable no-unused-vars */
    follow(token_id: string): void;
    unfollow(token_id: string): void;
    top(token_id: string): TopOfBook | null;
    read_book(token_id: string): Promise<RawBook | null>;
    /* eslint-enable no-unused-vars */
}

export interface EngineOptions {
    store: LimitOrderStore;
    executor: FillExecutor;
    prices: PriceFeed;
    lock: UserLock;
    // eslint-disable-next-line no-unused-vars
    publish: (user_id: string, update: OrderUpdatePayload) => void;
    spread_cents: number;
    quote_expiry_seconds: number;
    /** Shared memory of book shares already given out. Must be the same for
     *  every server process. */
    liquidity: LiquidityStore;
    /** False = orders can still be cancelled and closed, but nothing fills. */
    fills_enabled: boolean;
}

interface TokenReads {
    last_read_at: number;
    /** The last read gave no fill even though the price was reached. */
    came_up_empty: boolean;
    /** Only one read at a time, so an old answer cannot replace a new one. */
    reading: boolean;
}

const WAIT_REASON_BY_ERROR: Partial<Record<TradeErrorCode, WaitReason>> = {
    MARKET_PAUSED: "MARKET_PAUSED",
    MARKET_CLOSED_ON_POLYMARKET: "NOT_ACCEPTING_ORDERS",
    MARKET_NOT_ACCEPTING_ORDERS: "NOT_ACCEPTING_ORDERS",
    INSUFFICIENT_USDC: "LOW_USDC",
    INSUFFICIENT_SHARES: "LOW_SHARES",
    INSUFFICIENT_TREASURY: "PLATFORM_LIMIT",
    EXPOSURE_LIMIT: "PLATFORM_LIMIT",
};

export function token_for(order: WaitingOrder): string {
    const { yesTokenId, noTokenId } = order.market.polymarket;
    return order.outcome === "YES" ? yesTokenId : noTokenId;
}

export function is_paused(order: WaitingOrder): boolean {
    return order.market.status === "PAUSED" || order.market.exposure?.paused === true;
}

/** Why a waiting order must close now, or null if it may keep waiting. */
export function due_close_reason(order: WaitingOrder, now: number): LimitOrderCloseReason | null {
    const { market, expiresAt } = order;
    const ended_at = market.endAt.getTime();
    if (expiresAt && expiresAt.getTime() <= now && expiresAt.getTime() < ended_at) {
        return "TIME_EXPIRED";
    }
    if (market.status === "RESOLVED") return "MARKET_RESOLVED";
    if (market.status === "CANCELLED") return "MARKET_CANCELLED";
    if (ended_at <= now) return "MARKET_ENDED";
    return null;
}

/**
 * Watches prices for every waiting limit order and fills them. Runs on the
 * server, so the user does not need to be online.
 *
 * All state that matters is in Postgres. After a restart the engine reloads
 * the waiting orders and first finds out what happened to any fill that was
 * in progress. In-memory state is only a cache and speed limits.
 *
 * A live price change only starts a check. The fill itself always uses a
 * fresh book read, never the cached price.
 */
export default class LimitOrderEngine {
    private readonly opts: EngineOptions;
    private readonly by_token = new Map<string, WaitingOrder[]>();
    private readonly reads = new Map<string, TokenReads>();
    private readonly in_flight = new Set<string>();
    private readonly retry_after = new Map<string, number>();
    /** Book shares set aside for fills with no known result yet, by nonce. */
    private readonly set_aside = new Map<
        string,
        { token_id: string; book_side: BookSide; taken: TakenLevel[] }
    >();
    private timer: ReturnType<typeof setInterval> | null = null;
    private ticking: Promise<void> | null = null;
    private tick_again = false;

    constructor(opts: EngineOptions) {
        this.opts = opts;
    }

    public start(): void {
        if (this.timer) return;
        this.timer = setInterval(() => this.wake(), TICK_MS);
        this.wake();
        console.log(`[limit-orders] engine started (fills_enabled=${this.opts.fills_enabled})`);
    }

    public stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    /** Runs a tick now. Called by the timer and right after a new order. */
    public wake(): void {
        void this.tick().catch((err) => console.error("[limit-orders] tick failed", err));
    }

    /** One full pass. Calls that arrive during a pass share one extra pass. */
    public tick(): Promise<void> {
        if (this.ticking) {
            this.tick_again = true;
            return this.ticking;
        }
        this.ticking = (async () => {
            try {
                do {
                    this.tick_again = false;
                    await this.run_once();
                } while (this.tick_again);
            } finally {
                this.ticking = null;
            }
        })();
        return this.ticking;
    }

    /** Called on every live price change. Must stay cheap. */
    public on_price_change(token_id: string): void {
        if (!this.by_token.has(token_id)) return;
        void this.check_token(token_id).catch((err) => {
            console.error("[limit-orders] check failed", token_id, err);
        });
    }

    private async run_once(): Promise<void> {
        await this.settle_undecided();
        const waiting = await this.close_due(await this.opts.store.list_waiting());
        await this.sync_paused_notes(waiting);
        this.sync_tokens(waiting);

        const now = Date.now();
        const due = [...this.by_token.keys()].filter((t) => this.should_read(t, now));
        await Promise.all(
            due.slice(0, MAX_READS_PER_TICK).map((token_id) =>
                this.check_token(token_id).catch((err) => {
                    console.error("[limit-orders] check failed", token_id, err);
                }),
            ),
        );
    }

    // ───────────────── Closing ─────────────────

    private async close_due(orders: WaitingOrder[]): Promise<WaitingOrder[]> {
        const now = Date.now();
        const still_waiting: WaitingOrder[] = [];
        for (const order of orders) {
            const reason = due_close_reason(order, now);
            if (!reason) {
                still_waiting.push(order);
                continue;
            }
            // An order with a fill in progress is skipped here and closed on a
            // later tick, once that fill has a final result.
            if (await this.opts.store.close(order.id, reason)) {
                await this.publish_fresh(order.id);
            }
        }
        return still_waiting;
    }

    private async sync_paused_notes(orders: WaitingOrder[]): Promise<void> {
        for (const order of orders) {
            const paused = is_paused(order);
            const noted = order.waitReason === "MARKET_PAUSED";
            if (paused === noted) continue;
            await this.note(order, paused ? "MARKET_PAUSED" : null);
        }
    }

    // ───────────────── Watching prices ─────────────────

    private sync_tokens(orders: WaitingOrder[]): void {
        const next = new Map<string, WaitingOrder[]>();
        for (const order of orders) {
            const token_id = token_for(order);
            const list = next.get(token_id) ?? [];
            list.push(order);
            next.set(token_id, list);
        }
        for (const token_id of [...this.by_token.keys()]) {
            if (next.has(token_id)) continue;
            this.by_token.delete(token_id);
            this.reads.delete(token_id);
            this.opts.prices.unfollow(token_id);
        }
        for (const [token_id, list] of next) {
            const is_new = !this.by_token.has(token_id);
            this.by_token.set(token_id, list);
            if (is_new) this.opts.prices.follow(token_id);
        }
        const ids = new Set(orders.map((o) => o.id));
        for (const id of this.retry_after.keys()) {
            if (!ids.has(id)) this.retry_after.delete(id);
        }
    }

    /** Orders on this token that may start a fill now, best price first and
     *  then oldest first. */
    private fillable(token_id: string, now: number): WaitingOrder[] {
        if (!this.opts.fills_enabled) return [];
        return (this.by_token.get(token_id) ?? [])
            .filter(
                (o) =>
                    !this.in_flight.has(o.id) &&
                    (this.retry_after.get(o.id) ?? 0) <= now &&
                    o.pendingNonce === null &&
                    !is_paused(o) &&
                    due_close_reason(o, now) === null,
            )
            .sort((a, b) => {
                const better =
                    a.side === "BUY"
                        ? b.limitPriceCents - a.limitPriceCents
                        : a.limitPriceCents - b.limitPriceCents;
                return better || a.createdAt.getTime() - b.createdAt.getTime();
            });
    }

    private should_read(token_id: string, now: number): boolean {
        const orders = this.fillable(token_id, now);
        if (orders.length === 0) return false;
        const top = this.opts.prices.top(token_id);
        const reads = this.reads.get(token_id);
        if (reads?.reading) return false;
        const since_read = now - (reads?.last_read_at ?? 0);

        const reached = orders.some((o) => {
            const price = o.side === "BUY" ? top?.bestAsk : top?.bestBid;
            return price != null && this.inside_limit(o, price);
        });
        if (reached) {
            return since_read >= (reads?.came_up_empty ? READ_GAP_EMPTY_MS : READ_GAP_REACHED_MS);
        }
        if (!top) return since_read >= READ_GAP_NO_FEED_MS;
        return now - top.updatedAt > FEED_QUIET_AFTER_MS && since_read >= READ_GAP_QUIET_MS;
    }

    private inside_limit(order: WaitingOrder, price: number): boolean {
        return is_inside_limit({
            side: order.side,
            limit_cents: order.limitPriceCents,
            spread_cents: this.opts.spread_cents,
            price,
        });
    }

    private async check_token(token_id: string): Promise<void> {
        if (!this.should_read(token_id, Date.now())) return;
        const reads: TokenReads = {
            last_read_at: Date.now(),
            came_up_empty: false,
            reading: true,
        };
        this.reads.set(token_id, reads);
        const book = await this.opts.prices.read_book(token_id).finally(() => {
            reads.reading = false;
        });
        if (!book) return;

        // The planning runs inside the shared liquidity lock, so two checks
        // (even in two server processes) cannot hand out the same shares.
        const planned_at = Date.now();
        const started: StartedFill[] = [];
        try {
            await this.opts.liquidity.run(token_id, (ledger) =>
                this.plan_fills(token_id, book, ledger, planned_at, started),
            );
        } catch (err) {
            // The memory was not saved, so none of these fills may start.
            for (const { order } of started) this.in_flight.delete(order.id);
            if (err instanceof LiquidityBusyError) return;
            throw err;
        }
        reads.came_up_empty = started.length === 0;
        for (const { order, plan } of started) {
            void this.fill_and_clean_up(order, plan, planned_at);
        }
    }

    /** Runs inside the liquidity lock. No awaits here: the shares are given
     *  out in one go. Each started fill is marked in flight right away, so a
     *  second check cannot plan it again. */
    private plan_fills(
        token_id: string,
        book: RawBook,
        ledger: LiquidityLedger,
        planned_at: number,
        started: StartedFill[],
    ): void {
        ledger.observe(token_id, "bids", book.bids);
        ledger.observe(token_id, "asks", book.asks);
        for (const order of this.fillable(token_id, planned_at)) {
            const book_side = book_side_for(order.side);
            const plan = plan_fill({
                side: order.side,
                limit_cents: order.limitPriceCents,
                spread_cents: this.opts.spread_cents,
                remaining: order.size - order.filledSize,
                levels: ledger.available(token_id, book_side),
            });
            if (!plan) continue;
            ledger.take(token_id, book_side, plan.taken);
            this.in_flight.add(order.id);
            started.push({ order, plan });
        }
    }

    /** Puts shares back in the shared memory. If that fails, the shares stay
     *  marked as used. That is safe, it only under-fills. */
    private async give_back(
        token_id: string,
        book_side: BookSide,
        taken: TakenLevel[],
    ): Promise<void> {
        await this.opts.liquidity
            .run(
                token_id,
                (ledger) => ledger.give_back(token_id, book_side, taken),
                GIVE_BACK_WAIT_MS,
            )
            .catch((err) => {
                console.error("[limit-orders] could not return shares to the book", token_id, err);
            });
    }

    // ───────────────── Filling ─────────────────

    private async fill_and_clean_up(
        order: WaitingOrder,
        plan: FillPlan,
        planned_at: number,
    ): Promise<void> {
        let used_shares = false;
        try {
            used_shares = await this.opts.lock.run(
                order.userId,
                () => this.fill(order, plan, planned_at),
                LOCK_WAIT_MS,
            );
        } catch (err) {
            // A busy wallet (or a lock lost mid-trade) is normal. Try again soon.
            if (!(err instanceof WalletBusyError)) {
                console.error("[limit-orders] fill failed", order.id, err);
                this.cool_down(order.id);
            }
        } finally {
            if (!used_shares) {
                await this.give_back(token_for(order), book_side_for(order.side), plan.taken);
            }
            this.in_flight.delete(order.id);
        }
        // The cached copy of this order is out of date now.
        if (used_shares) this.wake();
    }

    /** Runs inside the user's wallet lock. Returns false when it is certain
     *  that no shares changed hands. */
    private async fill(order: WaitingOrder, plan: FillPlan, planned_at: number): Promise<boolean> {
        const fill: LimitFill = {
            orderId: order.id,
            userId: order.userId,
            marketDbId: order.marketId,
            side: order.side,
            outcome: order.outcome,
            sizeShares: plan.size,
            priceCents: plan.price_cents,
        };
        try {
            await this.opts.executor.check_limit_fill(fill);
        } catch (err) {
            if (!(err instanceof TradeError)) throw err;
            this.cool_down(order.id);
            const reason = WAIT_REASON_BY_ERROR[err.code];
            if (reason) await this.note(order, reason);
            return false;
        }
        if (Date.now() - planned_at > MAX_PLAN_AGE_MS) return false;

        // Solana enforces this time, so a slow fill can never land after the
        // end time the user picked.
        const now_unix = Math.floor(Date.now() / 1000);
        const ends_unix = Math.floor((order.expiresAt?.getTime() ?? Infinity) / 1000);
        const expires_at_unix = Math.min(now_unix + this.opts.quote_expiry_seconds, ends_unix);
        if (expires_at_unix <= now_unix) return false;
        // Last check before the hold changes. Stops here if the lock was lost.
        assert_wallet_lock_held(order.userId);
        const quoted = {
            ...fill,
            nonceHex: randomBytes(16).toString("hex"),
            expiresAtUnix: expires_at_unix,
        };
        const started = await this.opts.store.begin_fill({
            orderId: order.id,
            expectedFilled: order.filledSize,
            nonce: quoted.nonceHex,
            size: plan.size,
            priceCents: plan.price_cents,
            quoteExpiresAt: new Date(expires_at_unix * 1000),
        });
        if (!started) return false;
        this.set_aside.set(quoted.nonceHex, {
            token_id: token_for(order),
            book_side: book_side_for(order.side),
            taken: plan.taken,
        });

        try {
            const { txSig } = await this.opts.executor.submit_limit_fill(quoted);
            await this.settle(quoted.nonceHex, { landed: true, txSig });
        } catch (err) {
            // An error here does not prove that nothing happened: the network
            // can fail after Solana took the trade. The order stays locked
            // until settle_undecided has proof, so it can never fill twice.
            const message = err instanceof Error ? err.message : String(err);
            console.warn("[limit-orders] fill result unknown, checking", order.id, message);
            this.cool_down(order.id);
            await this.opts.store.note_fill_error(quoted.nonceHex, message).catch(() => {});
        }
        return true;
    }

    private async settle(
        nonce: string,
        result: { landed: true; txSig: string } | { landed: false },
    ): Promise<void> {
        const settled = await this.opts.store.settle_fill(nonce, result);
        const shares = this.set_aside.get(nonce);
        this.set_aside.delete(nonce);
        if (shares && !result.landed) {
            await this.give_back(shares.token_id, shares.book_side, shares.taken);
        }
        if (!settled) return;
        this.publish(
            settled.order,
            result.landed ? { size: settled.size, priceCents: settled.priceCents } : null,
        );
    }

    private async settle_undecided(): Promise<void> {
        for (const row of await this.opts.store.list_undecided()) {
            try {
                const outcome = await this.opts.executor.find_limit_fill_outcome(
                    LimitOrderEngine.to_quoted_fill(row),
                );
                if (outcome.kind === "undecided") continue;
                await this.settle(
                    row.nonce,
                    outcome.kind === "landed"
                        ? { landed: true, txSig: outcome.txSig }
                        : { landed: false },
                );
            } catch (err) {
                console.warn("[limit-orders] could not check fill yet", row.nonce, err);
            }
        }
    }

    private static to_quoted_fill(row: UndecidedFill): FillWithQuote {
        return {
            orderId: row.orderId,
            userId: row.order.userId,
            marketDbId: row.order.marketId,
            side: row.order.side,
            outcome: row.order.outcome,
            sizeShares: row.size,
            priceCents: row.priceCents,
            nonceHex: row.nonce,
            expiresAtUnix: Math.floor(row.quoteExpiresAt.getTime() / 1000),
        };
    }

    // ───────────────── Telling the user ─────────────────

    private async note(order: WaitingOrder, reason: WaitReason | null): Promise<void> {
        if (order.waitReason === reason) return;
        order.waitReason = reason;
        if (await this.opts.store.set_wait_reason(order.id, reason)) {
            await this.publish_fresh(order.id);
        }
    }

    private cool_down(order_id: string): void {
        this.retry_after.set(order_id, Date.now() + BLOCKED_COOLDOWN_MS);
    }

    private async publish_fresh(order_id: string): Promise<void> {
        const order = await this.opts.store.get(order_id);
        if (order) this.publish(order, null);
    }

    private publish(order: OrderWithMarket, fill: OrderUpdatePayload["fill"]): void {
        this.opts.publish(order.userId, { order: to_order_dto(order), fill });
    }
}
