/**
 * Limit orders against a real Postgres, with Solana and Polymarket faked.
 *
 * Needs an empty throwaway database with the migrations applied:
 *   TEST_DATABASE_URL=postgresql://... bun test
 * Skipped when TEST_DATABASE_URL is not set. It never uses DATABASE_URL, so
 * it cannot touch a real database by accident.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { OrderUpdatePayload } from "@solmarket/types";
import type { FillWithQuote } from "../services/service.limit-order-engine";
import type { RawBook } from "../services/service.limit-matching";
import type { LimitFill } from "../services/service.trade-orchestrator";
import { run_in_wallet_scope, type UserLock } from "../services/service.user-lock";

// eslint-disable-next-line turbo/no-undeclared-env-vars
const test_db = process.env.TEST_DATABASE_URL;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class LocalLock implements UserLock {
    private readonly tails = new Map<string, Promise<unknown>>();
    async run<T>(user_id: string, work: () => Promise<T>): Promise<T> {
        const before = this.tails.get(user_id) ?? Promise.resolve();
        const mine = before.catch(() => {}).then(() => run_in_wallet_scope(user_id, work));
        this.tails.set(user_id, mine);
        return mine;
    }
}

describe.skipIf(!test_db)("limit orders", () => {
    let mods: Awaited<ReturnType<typeof load>>;
    let world: ReturnType<typeof make_world>;

    async function load() {
        // eslint-disable-next-line turbo/no-undeclared-env-vars
        process.env.DATABASE_URL = test_db;
        Object.assign(process.env, {
            SERVER_REDIS_URL: "redis://unused",
            SERVER_PORT: "1",
            SERVER_AUTH_SECRET: "x".repeat(32),
            SERVER_RESEND_API_KEY: "x",
            SERVER_WEB_ORIGIN: "http://localhost:3000",
            SERVER_KEY_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
            SERVER_LIMIT_ORDERS_ENABLED: "true",
            SERVER_QUOTE_SPREAD_CENTS: "2",
        });
        const { prisma } = await import("@solmarket/database");
        const { default: EnvService } = await import("../config/config.env");
        EnvService.parse_env();
        const { default: Engine } = await import("../services/service.limit-order-engine");
        const { MemoryLiquidityStore } = await import("../services/service.liquidity-store");
        const { default: Store } = await import("../services/service.limit-order-store");
        const { default: Orders } = await import("../services/service.limit-orders");
        const { default: Holds } = await import("../services/service.order-holds");
        const { TradeError } = await import("../services/service.trade-errors");
        return {
            prisma,
            Engine,
            Store,
            Orders,
            Holds,
            TradeError,
            MemoryLiquidityStore,
        };
    }

    function make_world() {
        const lock = new LocalLock();
        const updates: OrderUpdatePayload[] = [];
        const submitted: FillWithQuote[] = [];
        const state = {
            book: { bids: [], asks: [] } as RawBook,
            check: async (_fill: LimitFill) => {},
            submit: async (_fill: FillWithQuote) => {},
            outcome: { kind: "undecided" } as
                | { kind: "landed"; txSig: string }
                | { kind: "never" }
                | { kind: "undecided" },
            usdc_micro: 1_000_000_000n,
            shares: 1_000n,
            quote_expiry_seconds: 5,
        };
        const store = new mods.Store();
        // One memory for all engines in this test, like one shared Redis.
        const liquidity = new mods.MemoryLiquidityStore();
        const make_engine = () =>
            new mods.Engine({
                store,
                lock,
                liquidity,
                spread_cents: 2,
                quote_expiry_seconds: state.quote_expiry_seconds,
                fills_enabled: true,
                publish: (_user, update) => updates.push(update),
                prices: {
                    follow: () => {},
                    unfollow: () => {},
                    top: () => null,
                    read_book: async () => structuredClone(state.book),
                },
                executor: {
                    check_limit_fill: (fill) => state.check(fill),
                    submit_limit_fill: async (fill) => {
                        submitted.push(fill);
                        await state.submit(fill);
                        return { txSig: `sig-${fill.nonceHex}` };
                    },
                    find_limit_fill_outcome: async () => state.outcome,
                },
            });
        const orders = new mods.Orders({
            redis: { publish: async () => 1 },
            lock,
        } as never);
        // Stand-ins for the two Solana balance reads.
        const validator = (orders as unknown as { validator: Record<string, unknown> }).validator;
        validator.fetch_user_usdc_lamports = async () => state.usdc_micro;
        validator.fetch_user_shares = async () => state.shares;
        return { state, updates, submitted, store, orders, make_engine };
    }

    async function make_market(end_in_ms = 3_600_000) {
        const id = crypto.randomUUID();
        return mods.prisma.market.create({
            data: {
                name: `Market ${id}`,
                description: "",
                solanaMarketPda: id,
                endAt: new Date(Date.now() + end_in_ms),
                polymarket: {
                    create: {
                        id,
                        yesTokenId: `yes-${id}`,
                        noTokenId: `no-${id}`,
                        tickSize: "0.01",
                        negRisk: false,
                    },
                },
                listing: { create: { status: "APPROVED" } },
            },
        });
    }

    async function make_user() {
        return mods.prisma.user.create({
            data: {
                email: `${crypto.randomUUID()}@test.dev`,
                custodialPublicKey: await fresh_pubkey(),
            },
        });
    }

    async function fresh_pubkey() {
        const { Keypair } = await import("@solana/web3.js");
        return Keypair.generate().publicKey.toBase58();
    }

    async function place(over: Record<string, unknown> = {}) {
        const market_id = (over.marketId as string) ?? (await make_market()).id;
        const user_id = (over.userId as string) ?? (await make_user()).id;
        return world.orders.place({
            side: "BUY",
            outcome: "YES",
            priceCents: 55,
            size: 100,
            expiresAt: null,
            requestId: crypto.randomUUID(),
            ...over,
            marketId: market_id,
            userId: user_id,
        });
    }

    const row = (id: string) => mods.prisma.limitOrder.findUniqueOrThrow({ where: { id } });

    async function until(check: () => Promise<boolean>, ms = 4_000) {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
            if (await check()) return;
            await sleep(20);
        }
        throw new Error("condition not reached in time");
    }

    beforeAll(async () => {
        mods = await load();
    });
    beforeEach(() => {
        world = make_world();
    });
    afterEach(async () => {
        await mods.prisma.limitOrderExecution.deleteMany();
        await mods.prisma.limitOrder.deleteMany();
    });

    test("waits above the price, fills when the price is reached", async () => {
        const order = await place();
        world.state.book.asks = [{ price: 0.6, size: 500 }];
        await world.make_engine().tick();
        expect(world.submitted).toHaveLength(0);

        world.state.book.asks = [{ price: 0.53, size: 500 }];
        await world.make_engine().tick();
        await until(async () => (await row(order.id)).status === "FILLED");
        expect(await row(order.id)).toMatchObject({ filledSize: 100, filledCostCents: 5_500 });
        expect(world.updates.at(-1)?.fill).toEqual({ size: 100, priceCents: 55 });
    });

    test("partial fill keeps the rest waiting and does not reuse the same shares", async () => {
        const order = await place();
        world.state.book.asks = [{ price: 0.5, size: 30 }];
        const engine = world.make_engine();
        await engine.tick();
        await until(async () => (await row(order.id)).filledSize === 30);
        expect((await row(order.id)).status).toBe("PARTIALLY_FILLED");

        await sleep(3_100);
        await engine.tick();
        await sleep(100);
        expect(world.submitted).toHaveLength(1);

        world.state.book.asks = [{ price: 0.5, size: 45 }];
        await sleep(3_100);
        await engine.tick();
        await until(async () => (await row(order.id)).filledSize === 45);
    }, 15_000);

    test("two engines at once never fill the same order twice", async () => {
        const order = await place();
        world.state.book.asks = [{ price: 0.5, size: 500 }];
        await Promise.all(Array.from({ length: 6 }, () => world.make_engine().tick()));
        await until(async () => (await row(order.id)).status === "FILLED");
        await sleep(200);
        expect(world.submitted).toHaveLength(1);
        expect((await row(order.id)).filledSize).toBe(100);
    });

    test("lost answer: order stays locked, then counts once when proven landed", async () => {
        world.state.quote_expiry_seconds = 1;
        world.state.submit = async () => {
            throw new Error("socket hang up");
        };
        const order = await place();
        world.state.book.asks = [{ price: 0.5, size: 500 }];
        await world.make_engine().tick();
        await until(async () => (await row(order.id)).pendingNonce !== null);

        // A restart: a new engine with no memory. No proof yet, so no retry.
        await sleep(1_200);
        await world.make_engine().tick();
        await sleep(100);
        expect(world.submitted).toHaveLength(1);

        world.state.outcome = { kind: "landed", txSig: "sig" };
        await Promise.all([world.make_engine().tick(), world.make_engine().tick()]);
        expect(await row(order.id)).toMatchObject({ status: "FILLED", filledSize: 100 });
    });

    test("fill proven to never happen: nothing counted, order fills on a later try", async () => {
        world.state.quote_expiry_seconds = 1;
        world.state.submit = async () => {
            throw new Error("rejected");
        };
        const order = await place();
        world.state.book.asks = [{ price: 0.5, size: 100 }];
        const engine = world.make_engine();
        await engine.tick();
        await until(async () => (await row(order.id)).pendingNonce !== null);
        await sleep(1_200);
        world.state.outcome = { kind: "never" };
        await engine.tick();
        expect(await row(order.id)).toMatchObject({ status: "OPEN", filledSize: 0 });

        world.state.submit = async () => {};
        await sleep(5_100);
        await engine.tick();
        await until(async () => (await row(order.id)).status === "FILLED");
    }, 15_000);

    test("cancel during a fill gives one final result", async () => {
        const order = await place();
        world.state.book.asks = [{ price: 0.5, size: 40 }];
        world.state.submit = () => sleep(600);
        await world.make_engine().tick();
        await until(async () => (await row(order.id)).pendingNonce !== null);

        const cancelling = world.orders.cancel(order_owner(await row(order.id)), order.id);
        await until(async () => (await row(order.id)).cancelRequestedAt !== null);
        // Only the 40 shares being filled stay held, not all 100.
        const user_id = (await row(order.id)).userId;
        expect(await mods.Holds.held_usdc_cents(user_id)).toBe(40 * 55);

        const result = await cancelling;
        expect(result).toMatchObject({ status: "CANCELLED", filledSize: 40, heldUsd: 0 });
        expect(result.message).toBe("40 of 100 shares filled. You cancelled the rest.");
        expect(await mods.Holds.held_usdc_cents(user_id)).toBe(0);
    });

    test("cancel that loses the race reports the full fill", async () => {
        const order = await place();
        world.state.book.asks = [{ price: 0.5, size: 500 }];
        world.state.submit = () => sleep(400);
        await world.make_engine().tick();
        await until(async () => (await row(order.id)).pendingNonce !== null);
        const result = await world.orders.cancel(order_owner(await row(order.id)), order.id);
        expect(result).toMatchObject({ status: "FILLED", filledSize: 100, cancelling: false });
    });

    test("holds money and shares, so they cannot be used twice", async () => {
        const user = await make_user();
        const market = await make_market();
        const base = { userId: user.id, marketId: market.id };
        world.state.usdc_micro = 100_000_000n; // $100
        const first = await place({ ...base, size: 150 }); // holds $82.50
        expect(first.heldUsd).toBe(82.5);
        await expect(place({ ...base, size: 40 })).rejects.toThrow("held by your open orders");
        await world.orders.cancel(user.id, first.id);
        await place({ ...base, size: 40 });

        world.state.shares = 50n;
        await place({ ...base, side: "SELL", size: 30 });
        await expect(place({ ...base, side: "SELL", size: 30 })).rejects.toThrow("20 YES shares");
        // YES holds do not block NO.
        await place({ ...base, side: "SELL", outcome: "NO", size: 50 });
    });

    test("two orders sent together cannot hold the same money", async () => {
        const user = await make_user();
        const market = await make_market();
        world.state.usdc_micro = 60_000_000n;
        const both = await Promise.allSettled([
            place({ userId: user.id, marketId: market.id }),
            place({ userId: user.id, marketId: market.id }),
        ]);
        expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    });

    test("the same request id places one order", async () => {
        const user = await make_user();
        const market = await make_market();
        const args = { userId: user.id, marketId: market.id, requestId: "same-request" };
        const [a, b] = await Promise.all([place(args), place(args)]);
        expect(a.id).toBe(b.id);
    });

    test("paused market: waits, then fills after it opens", async () => {
        const market = await make_market();
        const order = await place({ marketId: market.id });
        const set = (status: "PAUSED" | "OPEN") =>
            mods.prisma.market.update({ where: { id: market.id }, data: { status } });
        world.state.book.asks = [{ price: 0.5, size: 500 }];
        await set("PAUSED");
        const engine = world.make_engine();
        await engine.tick();
        expect(world.submitted).toHaveLength(0);
        expect((await row(order.id)).waitReason).toBe("MARKET_PAUSED");
        await set("OPEN");
        await engine.tick();
        await until(async () => (await row(order.id)).status === "FILLED");
    });

    test("closes on end time, market end and resolve, and frees the hold", async () => {
        const user = await make_user();
        const short = await make_market(300);
        const long = await make_market();
        const resolved = await make_market();
        const by_time = await place({
            userId: user.id,
            marketId: long.id,
            expiresAt: new Date(Date.now() + 200),
        });
        const by_end = await place({ userId: user.id, marketId: short.id });
        const by_resolve = await place({ userId: user.id, marketId: resolved.id });
        await mods.prisma.market.update({
            where: { id: resolved.id },
            data: { status: "RESOLVED", winningOutcome: "YES" },
        });
        await sleep(350);
        await world.make_engine().tick();
        expect((await row(by_time.id)).closeReason).toBe("TIME_EXPIRED");
        expect((await row(by_end.id)).closeReason).toBe("MARKET_ENDED");
        expect((await row(by_resolve.id)).closeReason).toBe("MARKET_RESOLVED");
        expect(await mods.Holds.held_usdc_cents(user.id)).toBe(0);
        const { closed } = await world.orders.list(user.id);
        expect(closed.map((o) => o.status)).toEqual(["EXPIRED", "EXPIRED", "EXPIRED"]);
        expect(closed[0]?.message).toContain("Nothing was filled.");
    });

    test("says why an order could not fill", async () => {
        const order = await place();
        world.state.book.asks = [{ price: 0.5, size: 500 }];
        world.state.check = async () => {
            throw new mods.TradeError("INSUFFICIENT_TREASURY", 503, "empty");
        };
        await world.make_engine().tick();
        await until(async () => (await row(order.id)).waitReason === "PLATFORM_LIMIT");
        expect(world.submitted).toHaveLength(0);
        expect((await row(order.id)).status).toBe("OPEN");
    });

    test("cancel all, and nobody can cancel someone else's order", async () => {
        const user = await make_user();
        const market = await make_market();
        const base = { userId: user.id, marketId: market.id, size: 10 };
        const mine = await Promise.all([place(base), place(base), place(base)]);
        const stranger = await make_user();
        await expect(world.orders.cancel(stranger.id, mine[0]!.id)).rejects.toThrow("not found");
        const closed = await world.orders.cancel_all(user.id);
        expect(closed.map((o) => o.status)).toEqual(["CANCELLED", "CANCELLED", "CANCELLED"]);
    });
});

function order_owner(order: { userId: string }): string {
    return order.userId;
}
