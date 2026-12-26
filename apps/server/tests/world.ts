import { sleep } from "bun";
import { expect } from "bun:test";
import { Keypair } from "@solana/web3.js";
import { prisma } from "@solmarket/database";
import type { Outcome, Side } from "@solmarket/database";
import type { FindOrderInput, MarketOrderInput, PreparedOrder } from "@solmarket/polymarket-client";
import Reconciler from "../services/trade/reconciler";
import SpareSeller from "../services/trade/spare-seller";
import TradeEngine, { SimulatedCrash, type Checkpoint } from "../services/trade/trade.engine";
import TradeWorker from "../services/trade/trade.worker";
import { turn_hedging_on } from "../services/trade/hedging-switch";
import type {
    PolymarketGateway,
    SolanaGateway,
    SolanaOrder,
    TradeRequest,
} from "../services/trade/trade.types";

const SHARE = 1_000_000n;
let counter = 0;

/** A pretend Polymarket. It keeps its state when our "server" crashes. */
export class FakePolymarket implements PolymarketGateway {
    public balances = new Map<string, bigint>();
    public sent = new Map<string, number>();
    public ask = 50;
    public bid = 48;
    /** Part of each order that fills. 1.02 means a better price gave more. */
    public fill_ratio = 1;
    public answer: "clear" | "lost_reply" | "never_arrived" | "slow" | "reject" = "clear";
    /** find_order says "never heard of it" until this time. */
    public visible_after = 0;
    public other_order_ids: string[] = [];
    public clock: () => number = Date.now;
    private orders = new Map<string, MarketOrderInput>();
    private fills = new Map<string, bigint>();

    can_trade = () => true;
    async get_top_of_book() {
        return { bestAskCents: this.ask, bestBidCents: this.bid, bestAskSize: 1, bestBidSize: 1 };
    }
    async prepare_market_order(input: MarketOrderInput): Promise<PreparedOrder> {
        const orderId = `order-${++counter}`;
        this.orders.set(orderId, input);
        return { orderId, signed: { orderId } as unknown as PreparedOrder["signed"] };
    }
    async submit_order(prepared: PreparedOrder) {
        const id = prepared.orderId;
        this.sent.set(id, (this.sent.get(id) ?? 0) + 1);
        if (this.answer === "never_arrived") return { kind: "UNKNOWN" as const, reason: "network" };
        if (this.answer === "reject") return { kind: "REJECTED" as const, reason: "no match" };
        const order = this.orders.get(id)!;
        const filled = BigInt(Math.round(order.sizeShares * this.fill_ratio * 1_000_000));
        const held = this.balances.get(order.tokenId) ?? 0n;
        if (order.side === "SELL" && filled > held) {
            return { kind: "REJECTED" as const, reason: "not enough balance" };
        }
        if (filled === 0n) return { kind: "REJECTED" as const, reason: "no match" };
        this.balances.set(order.tokenId, order.side === "BUY" ? held + filled : held - filled);
        this.fills.set(id, filled);
        if (this.answer === "lost_reply") return { kind: "UNKNOWN" as const, reason: "504" };
        if (this.answer === "slow") await sleep(400);
        return {
            kind: "FILLED" as const,
            orderId: id,
            filledMicro: filled,
            avgPriceCents: order.priceCents,
        };
    }
    async find_order({ orderId }: FindOrderInput) {
        const filled = this.fills.get(orderId);
        if (filled === undefined || this.clock() < this.visible_after) {
            return { state: "NOT_FOUND" as const, otherOrderIds: this.other_order_ids };
        }
        const avgPriceCents = this.orders.get(orderId)!.priceCents;
        return { state: "FINAL" as const, filledMicro: filled, avgPriceCents };
    }
    async get_share_balance_micro(token_id: string) {
        return this.balances.get(token_id) ?? 0n;
    }
}

/** A pretend Solana. Each nonce works once, like the real program. */
export class FakeSolana implements SolanaGateway {
    public answer: "clear" | "lost_reply" | "never_arrived" | "reject" = "clear";
    public totals = { yes: 0n, no: 0n };
    public landed = new Map<string, string>();
    public clock: () => number = Date.now;
    private pending = new Map<string, SolanaOrder & { signature: string }>();

    async prepare(order: SolanaOrder) {
        const signature = `tx-${++counter}`;
        this.pending.set(signature, { ...order, signature });
        return {
            txSignature: signature,
            rawTransaction: Buffer.from(signature),
            // "Height" is just seconds here. A transaction lives 60 seconds.
            lastValidBlockHeight: Math.floor(this.clock() / 1000) + 60,
            quoteSignature: "sig",
            quoteExpiresAt: new Date(this.clock() + 5_000),
        };
    }
    async send(raw: Buffer) {
        if (this.answer === "reject") return { kind: "REJECTED" as const, reason: "refused" };
        if (this.answer === "never_arrived") return { kind: "UNKNOWN" as const };
        const order = this.pending.get(raw.toString())!;
        if (this.landed.has(order.nonceHex)) return { kind: "REJECTED" as const, reason: "used" };
        this.landed.set(order.nonceHex, order.signature);
        const change = BigInt(order.side === "BUY" ? order.sizeShares : -order.sizeShares);
        this.totals[order.outcome === "YES" ? "yes" : "no"] += change;
        return { kind: this.answer === "lost_reply" ? ("UNKNOWN" as const) : ("SENT" as const) };
    }
    async check(input: { nonceHex: string; lastValidBlockHeight: number }) {
        const signature = this.landed.get(input.nonceHex);
        if (signature) return { state: "LANDED" as const, txSignature: signature };
        const expired = this.clock() / 1000 > input.lastValidBlockHeight;
        return { state: expired ? ("NOT_LANDED" as const) : ("UNKNOWN" as const) };
    }
    async get_market_totals() {
        return { ...this.totals };
    }
}

/** One fresh market with its own Polymarket, Solana and "server". */
export class World {
    public poly = new FakePolymarket();
    public solana = new FakeSolana();
    public market_id = "";
    public user_id = "";
    public yes = "";
    public crash_at: Checkpoint | null = null;
    private skipped_ms = 0;

    static async create(opts: { hedging?: boolean } = {}): Promise<World> {
        const w = new World();
        const n = ++counter;
        // Background jobs look at every open market. Leave them only this one.
        await prisma.market.updateMany({ data: { status: "RESOLVED" } });
        w.poly.clock = w.solana.clock = w.now;
        w.yes = `yes-${n}`;
        w.user_id = (await prisma.user.create({ data: { email: `u${n}@test` } })).id;
        const market = await prisma.market.create({
            data: {
                name: `m${n}`,
                description: "",
                solanaMarketPda: Keypair.generate().publicKey.toBase58(),
                endAt: new Date(Date.now() + 86_400_000),
                polymarket: {
                    create: {
                        id: `p${n}`,
                        yesTokenId: w.yes,
                        noTokenId: `no-${n}`,
                        tickSize: "0.01",
                        negRisk: false,
                    },
                },
            },
        });
        w.market_id = market.id;
        if (opts.hedging !== false) await turn_hedging_on(w.poly, w.solana, w.market_id);
        return w;
    }

    now = () => Date.now() + this.skipped_ms;
    skip(ms: number) {
        this.skipped_ms += ms;
    }

    /** A new engine each time, like a server that just started. */
    engine(): TradeEngine {
        return new TradeEngine({
            poly: this.poly,
            solana: this.solana,
            preflight: {
                assert_pretrade: async () => {},
                assert_treasury_can_cover: async () => {},
            },
            now: this.now,
            on_checkpoint: (point) => {
                if (point !== this.crash_at) return;
                this.crash_at = null;
                throw new SimulatedCrash(point);
            },
        });
    }
    seller = () => new SpareSeller(this.poly, this.now);
    reconciler = () => new Reconciler(this.poly, this.solana);
    worker = () => new TradeWorker(this.engine(), this.reconciler(), this.seller(), this.now);

    request(
        request_id: string,
        size = 50,
        side: Side = "BUY",
        outcome: Outcome = "YES",
    ): TradeRequest {
        return {
            userId: this.user_id,
            marketDbId: this.market_id,
            side,
            outcome,
            sizeShares: size,
            requestId: request_id,
        };
    }
    trade = (id: string, size = 50, side: Side = "BUY") =>
        this.engine().execute(this.request(id, size, side), 0);

    /** Real spare shares: held on Polymarket and written in our records. */
    async add_spare(shares: number, age_ms = 0) {
        const id = `spare-${++counter}`;
        this.poly.balances.set(
            this.yes,
            (this.poly.balances.get(this.yes) ?? 0n) + BigInt(shares) * SHARE,
        );
        await prisma.polymarketOrder.create({
            data: {
                orderId: id,
                marketId: this.market_id,
                tokenId: this.yes,
                side: "BUY",
                outcome: "YES",
                requestedShares: shares,
                limitCents: 40,
                status: "SETTLED",
                filledMicro: BigInt(shares) * SHARE,
            },
        });
        return prisma.platformInventory.create({
            data: {
                marketId: this.market_id,
                polymarketOrderId: id,
                polymarketTokenId: this.yes,
                side: "BUY",
                outcome: "YES",
                shares,
                avgPriceCents: 40,
                reason: "MANUAL",
                createdAt: new Date(Date.now() - age_ms),
            },
        });
    }

    /** Lets background recovery work until nothing is left open. */
    async recover(first_wait_ms: number) {
        this.skip(first_wait_ms);
        for (let i = 0; i < 6; i++) {
            await this.worker().recover();
            if (!(await this.open_trades())) return;
            this.skip(130_000);
        }
    }
    open_trades = () =>
        prisma.trade.count({
            where: { marketId: this.market_id, stage: { notIn: ["COMPLETED", "FAILED"] } },
        });
    get_trade = (request_id: string) =>
        prisma.trade.findUniqueOrThrow({
            where: { userId_requestId: { userId: this.user_id, requestId: request_id } },
            include: { fill: { include: { hedge: true } }, order: true, reservations: true },
        });
    spares = () =>
        prisma.platformInventory.findMany({
            where: { marketId: this.market_id },
            orderBy: { createdAt: "asc" },
        });

    /**
     * The rule every test must keep: each share we hold on Polymarket is
     * owned by a user, is free spare, or is a part of a share too small to use.
     */
    async expect_records_match() {
        expect(await this.reconciler().check_market(this.market_id)).toBe("MATCH");
        for (const count of this.poly.sent.values()) expect(count).toBe(1);
        const rows = await this.spares();
        const orders = await prisma.polymarketOrder.findMany({
            where: { marketId: this.market_id },
        });
        let free = 0;
        for (const r of rows) {
            expect(r.reservedShares).toBe(0);
            free += r.shares - r.usedShares;
        }
        const held = this.poly.balances.get(this.yes) ?? 0n;
        const gap = held - (this.solana.totals.yes + BigInt(free)) * SHARE;
        const dust = orders.reduce(
            (sum, o) => sum + (o.side === "BUY" ? 1n : -1n) * (o.filledMicro % SHARE),
            0n,
        );
        expect(gap).toBe(dust);
    }
}
