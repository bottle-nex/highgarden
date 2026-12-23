import type Redis from "ioredis";
import { prisma } from "@solmarket/database";
import type { Outcome, Side } from "@solmarket/database";
import { REDIS_CHANNELS } from "@solmarket/polymarket-contracts";
import {
    LIMIT_ORDER_MAX_SHARES,
    LIMIT_ORDER_MIN_VALUE_CENTS,
    type LimitOrderDTO,
    type OrderUpdatePayload,
} from "@solmarket/types";
import { ENV } from "../config/config.env";
import type { ClobClient } from "../polymarket/clob";
import type RedisSubscriber from "../socket/socket.subscriber";
import type BookCache from "./service.book-cache";
import LimitOrderEngine, { type PriceFeed } from "./service.limit-order-engine";
import LimitOrderStore from "./service.limit-order-store";
import { to_order_dto, type OrderWithMarket } from "./service.limit-order-view";
import PreTradeValidator from "./service.pre-trade-validator";
import TradeOrchestratorService from "./service.trade-orchestrator";
import { RedisLiquidityStore } from "./service.liquidity-store";
import { WalletBusyError, assert_wallet_lock_held, type UserLock } from "./service.user-lock";

/** Keeps one user from filling the engine with thousands of orders. */
const MAX_WAITING_PER_USER = 100;
/** How long a cancel waits for a fill in progress to get its final result.
 *  Longer than the quote expiry, which is when the result becomes provable. */
const CANCEL_WAIT_MS = 12_000;
const CANCEL_POLL_MS = 300;

/** Message on the `user_orders` Redis channel. */
export type UserOrderEvent = { userId: string } & OrderUpdatePayload;

export type LimitOrderErrorCode =
    | "LIMIT_ORDERS_DISABLED"
    | "MARKET_NOT_FOUND"
    | "MARKET_NOT_LISTED_ON_SOLANA"
    | "MARKET_PAUSED"
    | "MARKET_ENDED"
    | "MARKET_RESOLVED"
    | "INVALID_ORDER"
    | "TOO_MANY_ORDERS"
    | "ORDER_NOT_FOUND"
    | "WALLET_BUSY";

export class LimitOrderError extends Error {
    public readonly code: LimitOrderErrorCode;
    public readonly status: number;

    constructor(code: LimitOrderErrorCode, status: number, message: string) {
        super(message);
        this.code = code;
        this.status = status;
        this.name = "LimitOrderError";
    }
}

export interface PlaceOrderArgs {
    userId: string;
    marketId: string;
    side: Side;
    outcome: Outcome;
    priceCents: number;
    size: number;
    expiresAt: Date | null;
    requestId: string;
}

interface Deps {
    redis: Redis;
    lock: UserLock;
    book_cache: BookCache;
    clob: ClobClient;
}

/** Place, list and cancel limit orders. Filling is LimitOrderEngine's job. */
export default class LimitOrdersService {
    private readonly deps: Deps;
    private readonly store = new LimitOrderStore();
    private readonly validator = new PreTradeValidator();
    private engine: LimitOrderEngine | null = null;

    constructor(deps: Deps) {
        this.deps = deps;
    }

    public start(feeds: RedisSubscriber): void {
        const { book_cache, clob, lock } = this.deps;
        const prices: PriceFeed = {
            follow: (token_id) => feeds.subscribe(token_id),
            unfollow: (token_id) => feeds.unsubscribe(token_id),
            top: (token_id) => book_cache.getTopOfBook(token_id),
            read_book: (token_id) => clob.fetch_book(token_id),
        };
        const engine = new LimitOrderEngine({
            store: this.store,
            executor: new TradeOrchestratorService(),
            prices,
            lock,
            publish: (user_id, update) => this.publish(user_id, update),
            spread_cents: ENV.SERVER_QUOTE_SPREAD_CENTS,
            quote_expiry_seconds: ENV.SERVER_QUOTE_EXPIRY_SECONDS,
            liquidity: new RedisLiquidityStore(this.deps.redis),
            fills_enabled: ENV.SERVER_LIMIT_ORDERS_ENABLED,
        });
        book_cache.set_listener((token_id) => engine.on_price_change(token_id));
        engine.start();
        this.engine = engine;
    }

    // ───────────────── Place ─────────────────

    public async place(args: PlaceOrderArgs): Promise<LimitOrderDTO> {
        if (!ENV.SERVER_LIMIT_ORDERS_ENABLED) {
            throw new LimitOrderError(
                "LIMIT_ORDERS_DISABLED",
                503,
                "Limit orders are turned off right now. Please try again later.",
            );
        }
        LimitOrdersService.assert_order_shape(args);
        const order = await this.run_locked(args.userId, () => this.place_locked(args));
        this.publish(order.userId, { order: to_order_dto(order), fill: null });
        this.engine?.wake();
        return to_order_dto(order);
    }

    /** Inside the wallet lock, so the balance check and the new hold cannot
     *  overlap with another spend of the same user. */
    private async place_locked(args: PlaceOrderArgs): Promise<OrderWithMarket> {
        const existing = await this.store.find_by_request(args.userId, args.requestId);
        if (existing) return existing;

        const market = await LimitOrdersService.load_open_market(args.marketId);
        if ((await this.store.count_waiting(args.userId)) >= MAX_WAITING_PER_USER) {
            throw new LimitOrderError(
                "TOO_MANY_ORDERS",
                409,
                `You can have up to ${MAX_WAITING_PER_USER} open orders. Cancel one to place another.`,
            );
        }
        await this.validator.assert_affordable({
            userId: args.userId,
            side: args.side,
            outcome: args.outcome,
            sizeShares: args.size,
            priceCents: args.priceCents,
            marketDbId: market.id,
            marketPda: market.solanaMarketPda,
        });
        // An end time after the market end means the same as "until the market
        // ends", so store it that way.
        const ends_first = args.expiresAt !== null && args.expiresAt < market.endAt;
        // Last check before the new hold is written. Stops here if the lock was lost.
        assert_wallet_lock_held(args.userId);
        return this.store.create({
            userId: args.userId,
            marketId: market.id,
            side: args.side,
            outcome: args.outcome,
            limitPriceCents: args.priceCents,
            size: args.size,
            expiresAt: ends_first ? args.expiresAt : null,
            requestId: args.requestId,
        });
    }

    private static assert_order_shape(args: PlaceOrderArgs): void {
        const fail = (message: string) => new LimitOrderError("INVALID_ORDER", 400, message);
        if (!Number.isInteger(args.priceCents) || args.priceCents < 1 || args.priceCents > 99) {
            throw fail("Price must be a whole number from 1¢ to 99¢.");
        }
        if (!Number.isInteger(args.size) || args.size < 1 || args.size > LIMIT_ORDER_MAX_SHARES) {
            throw fail(
                `Shares must be a whole number from 1 to ${LIMIT_ORDER_MAX_SHARES.toLocaleString("en-US")}.`,
            );
        }
        if (args.priceCents * args.size < LIMIT_ORDER_MIN_VALUE_CENTS) {
            throw fail("The order must be worth at least $1.");
        }
        if (args.expiresAt && args.expiresAt.getTime() <= Date.now()) {
            throw fail("The end time must be in the future.");
        }
    }

    private static async load_open_market(market_id: string) {
        const market = await prisma.market.findUnique({
            where: { id: market_id },
            include: { listing: true, exposure: true },
        });
        if (!market || market.listing?.status !== "APPROVED") {
            throw new LimitOrderError("MARKET_NOT_FOUND", 404, "Market not found.");
        }
        const pda = market.solanaMarketPda;
        if (!pda) {
            throw new LimitOrderError(
                "MARKET_NOT_LISTED_ON_SOLANA",
                409,
                "Trading is not yet available on this market.",
            );
        }
        if (market.status === "RESOLVED" || market.status === "CANCELLED") {
            throw new LimitOrderError("MARKET_RESOLVED", 409, "This market is closed.");
        }
        if (market.endAt.getTime() <= Date.now()) {
            throw new LimitOrderError("MARKET_ENDED", 409, "This market has ended.");
        }
        if (market.status === "PAUSED" || market.exposure?.paused) {
            throw new LimitOrderError(
                "MARKET_PAUSED",
                409,
                "This market is paused. You can place orders when it opens again.",
            );
        }
        return { id: market.id, endAt: market.endAt, solanaMarketPda: pda };
    }

    private async run_locked<T>(user_id: string, work: () => Promise<T>): Promise<T> {
        try {
            return await this.deps.lock.run(user_id, work);
        } catch (err) {
            if (err instanceof WalletBusyError) {
                throw new LimitOrderError("WALLET_BUSY", 409, err.message);
            }
            throw err;
        }
    }

    // ───────────────── List ─────────────────

    public async list(
        user_id: string,
    ): Promise<{ open: LimitOrderDTO[]; closed: LimitOrderDTO[] }> {
        const [open, closed] = await Promise.all([
            this.store.list_waiting(user_id),
            this.store.list_closed(user_id),
        ]);
        return { open: open.reverse().map(to_order_dto), closed: closed.map(to_order_dto) };
    }

    // ───────────────── Cancel ─────────────────

    /**
     * Cancels one order and returns its final state. If a fill is in progress
     * the rest of the hold is freed right away, and we wait for that fill so
     * the user gets one answer: filled, partly filled, or cancelled.
     */
    public async cancel(user_id: string, order_id: string): Promise<LimitOrderDTO> {
        const deadline = Date.now() + CANCEL_WAIT_MS;
        let told_user = false;
        for (;;) {
            const order = await this.store.get(order_id);
            if (!order || order.userId !== user_id) {
                throw new LimitOrderError("ORDER_NOT_FOUND", 404, "Order not found.");
            }
            if (order.closedAt) return to_order_dto(order);

            if (await this.store.close(order_id, "USER_CANCELLED")) {
                const closed = await this.store.get(order_id);
                const dto = to_order_dto(closed ?? order);
                this.publish(user_id, { order: dto, fill: null });
                return dto;
            }

            await this.store.request_cancel(order_id);
            const waiting = (await this.store.get(order_id)) ?? order;
            if (!told_user && waiting.cancelRequestedAt && !waiting.closedAt) {
                told_user = true;
                this.publish(user_id, { order: to_order_dto(waiting), fill: null });
            }
            // Still not known. The order closes by itself once it is, and the
            // socket tells the user then.
            if (Date.now() >= deadline) return to_order_dto(waiting);
            await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_MS));
        }
    }

    public async cancel_all(user_id: string): Promise<LimitOrderDTO[]> {
        const waiting = await this.store.list_waiting(user_id);
        return Promise.all(waiting.map((o) => this.cancel(user_id, o.id)));
    }

    /** Tells every server process, so the one holding the user's socket can
     *  pass it on. A lost message is fine: the web app also re-reads. */
    private publish(user_id: string, update: OrderUpdatePayload): void {
        const event: UserOrderEvent = { userId: user_id, ...update };
        this.deps.redis
            .publish(REDIS_CHANNELS.user_orders, JSON.stringify(event))
            .catch((err) => console.warn("[limit-orders] publish failed", (err as Error).message));
    }
}
