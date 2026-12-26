import { sleep } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@solmarket/database";
import type { Outcome, PolymarketOrder, Prisma, Side, Trade } from "@solmarket/database";
import { ENV } from "../../config/config.env";
import { TradeError, type TradeErrorCode } from "../service.trade-errors";
import { pause_market } from "./hedger-events";
import {
    MICRO_PER_SHARE,
    claim_send,
    look_up_order,
    send_order,
    type OrderOutcome,
} from "./polymarket-orders";
import { add_spare, close_reservations, reserve_spare } from "./spare-shares";
import type {
    PolymarketGateway,
    SolanaGateway,
    TradeRequest,
    TradeResult,
    TradeView,
} from "./trade.types";

type Tx = Prisma.TransactionClient;
type FullTrade = Prisma.TradeGetPayload<{
    include: { order: true; reservations: { include: { inventory: true } } };
}>;

/** Polymarket refuses orders below $1. */
const POLYMARKET_MIN_CENTS = 100;
/** A trade that sent nothing for this long was interrupted. Undo it. */
const UNSENT_LIMIT_MS = 30_000;
/** After this long the user has moved on. Undo instead of finishing late. */
const FINISH_LIMIT_MS = 60_000;
const POLL_MS = 1_000;

const FINISHED = new Set(["COMPLETED", "FAILED", "NEEDS_REVIEW"]);

/** Every point where a crash would leave different work behind. */
export type Checkpoint =
    | "created"
    | "reserved"
    | "order_saved"
    | "send_claimed"
    | "order_sent"
    | "order_settled"
    | "solana_saved"
    | "solana_sent"
    | "completed"
    | "undone";

export interface TradeEngineDeps {
    poly: PolymarketGateway;
    solana: SolanaGateway;
    /** Checks run before a trade is saved. Throws TradeError to refuse. */
    preflight: {
        assert_pretrade(_args: {
            userId: string;
            side: Side;
            outcome: Outcome;
            sizeShares: number;
            marketPda: string;
            polymarketMarketId: string;
            tokenId: string;
            polymarketSide: Side;
            topAskCents: number | null;
            topBidCents: number | null;
            mode?: "hedge" | "no-hedge";
        }): Promise<void>;
        assert_treasury_can_cover(_shares: number, _price_cents: number): Promise<void>;
    };
    now?: () => number;
    /** Tests use this to stop the server at an exact point. */
    on_checkpoint?: (_point: Checkpoint) => void;
}

interface TradableMarket {
    id: string;
    polyMarketId: string;
    pda: string;
    tokenId: string;
    tickSize: string;
    negRisk: boolean;
    hedged: boolean;
}

/** Another worker changed the trade first. Read it again. */
class TradeMovedError extends Error {}

/**
 * Runs every user trade, step by step. The server is the only program that
 * places Polymarket orders, so a trade can never be hedged by two owners.
 *
 *   CREATED → RESERVED → ORDERING → HEDGED → SUBMITTING → COMPLETED
 *
 * Rules that make a crash safe at any point:
 *   1. A step is saved before the outside call it describes.
 *   2. An order or transaction is sent once. If the answer is unclear we ask
 *      Polymarket or Solana what happened. We never guess and never resend.
 *   3. Each change checks `version`, so only one worker can make it.
 */
export default class TradeEngine {
    private readonly deps: TradeEngineDeps;

    constructor(deps: TradeEngineDeps) {
        this.deps = deps;
    }

    // ───────────────── Called by the HTTP layer ─────────────────

    /**
     * Starts a trade, or returns the existing one for the same request id.
     * Waits up to `wait_ms` for the end, then reports PENDING.
     */
    public async execute(req: TradeRequest, wait_ms: number): Promise<TradeView> {
        const request_id = req.requestId ?? randomUUID();
        const deadline = this.now() + wait_ms;
        const existing = await this.find_by_request(req.userId, request_id);
        const trade = existing ?? (await this.create(req, request_id));
        this.assert_same_request(trade, req);
        return this.run(trade.id, deadline);
    }

    /** The current state of a trade, or null when we never received it. */
    public async get_view(user_id: string, request_id: string): Promise<TradeView | null> {
        const trade = await this.find_by_request(user_id, request_id);
        return trade ? this.view(await this.load(trade.id)) : null;
    }

    /** Moves one trade forward as far as possible right now. For recovery. */
    public async resume(trade_id: string): Promise<TradeView> {
        return this.run(trade_id, 0);
    }

    /** A person decided what a NEEDS_REVIEW order really filled. */
    public async settle_by_hand(
        trade_id: string,
        filled_micro: bigint,
        avg_cents: number | null,
    ): Promise<TradeView> {
        const trade = await this.load(trade_id);
        if (trade.stage !== "NEEDS_REVIEW" || trade.order?.status !== "OPEN") {
            throw new Error(`trade ${trade_id} is not waiting for a review`);
        }
        await this.settle(trade, trade.order, {
            kind: "SETTLED",
            filledMicro: filled_micro,
            avgPriceCents: avg_cents,
        });
        return this.resume(trade_id);
    }

    // ───────────────── Starting ─────────────────

    private async create(req: TradeRequest, request_id: string): Promise<Trade> {
        const market = await this.load_market(req.marketDbId, req.outcome);
        const top = await this.deps.poly.get_top_of_book(market.tokenId).catch(() => null);
        await this.deps.preflight.assert_pretrade({
            userId: req.userId,
            side: req.side,
            outcome: req.outcome,
            sizeShares: req.sizeShares,
            marketPda: market.pda,
            polymarketMarketId: market.polyMarketId,
            tokenId: market.tokenId,
            polymarketSide: req.side,
            topAskCents: top?.bestAskCents ?? null,
            topBidCents: top?.bestBidCents ?? null,
            mode: market.hedged ? "hedge" : "no-hedge",
        });
        try {
            const trade = await prisma.trade.create({
                data: {
                    requestId: request_id,
                    userId: req.userId,
                    marketId: req.marketDbId,
                    side: req.side,
                    outcome: req.outcome,
                    requestedShares: req.sizeShares,
                    hedged: market.hedged,
                    nonce: derive_nonce(req.userId, request_id),
                },
            });
            this.checkpoint("created");
            return trade;
        } catch (err) {
            // The same request arrived twice at once. Both follow one trade.
            const winner = is_duplicate(err)
                ? await this.find_by_request(req.userId, request_id)
                : null;
            if (!winner) throw err;
            return winner;
        }
    }

    private async load_market(market_id: string, outcome: Outcome): Promise<TradableMarket> {
        const row = await prisma.market.findUnique({
            where: { id: market_id },
            include: { polymarket: true, exposure: true },
        });
        if (!row?.polymarket) throw new TradeError("MARKET_NOT_FOUND", 409, "market not found");
        if (!row.solanaMarketPda) {
            throw new TradeError(
                "MARKET_NOT_LISTED_ON_SOLANA",
                409,
                "market has no on-chain PDA. Approve it via Approve + List on Solana first",
            );
        }
        if (row.status === "PAUSED" || row.exposure?.paused) {
            const detail =
                row.pausedReason === "UMA_DISPUTE"
                    ? "this market is closed due to a Polymarket UMA dispute. Trading will resume once it's resolved"
                    : "market is paused";
            throw new TradeError("MARKET_PAUSED", 409, detail);
        }
        if (row.status !== "OPEN") {
            throw new TradeError("MARKET_RESOLVED", 409, "market is closed, no more trades");
        }
        if (row.endAt.getTime() <= this.now()) {
            throw new TradeError("MARKET_ENDED", 409, "market has ended, no more trades");
        }
        const exposure = Math.abs(row.exposure?.unhedgedUsd ?? 0);
        if (exposure >= ENV.SERVER_UNHEDGED_DELTA_CAP_USD) {
            throw new TradeError(
                "EXPOSURE_LIMIT",
                429,
                `platform exposure on this market ($${exposure}) hit the cap of $${ENV.SERVER_UNHEDGED_DELTA_CAP_USD}`,
            );
        }
        const hedged = ENV.SERVER_HEDGING_ENABLED && row.hedgingEnabled;
        if (hedged && !this.deps.poly.can_trade()) {
            throw new TradeError("TRADE_UNAVAILABLE", 503, "polymarket credentials are missing");
        }
        return {
            id: row.id,
            polyMarketId: row.polyMarketId,
            pda: row.solanaMarketPda,
            tokenId: outcome === "YES" ? row.polymarket.yesTokenId : row.polymarket.noTokenId,
            tickSize: row.polymarket.tickSize,
            negRisk: row.polymarket.negRisk,
            hedged,
        };
    }

    private assert_same_request(trade: Trade, req: TradeRequest): void {
        const same =
            trade.marketId === req.marketDbId &&
            trade.side === req.side &&
            trade.outcome === req.outcome &&
            trade.requestedShares === req.sizeShares;
        if (same) return;
        throw new TradeError(
            "DUPLICATE_REQUEST",
            409,
            "this requestId was already used for a different trade",
        );
    }

    // ───────────────── The loop ─────────────────

    private async run(trade_id: string, deadline: number): Promise<TradeView> {
        for (;;) {
            const trade = await this.load(trade_id);
            if (FINISHED.has(trade.stage)) return this.view(trade);
            const progress = await this.step(trade);
            if (progress === "MOVED") continue;
            if (this.now() >= deadline) return this.view(await this.load(trade_id));
            await sleep(POLL_MS);
        }
    }

    /** One step. WAIT means the truth is not known yet. */
    private async step(trade: FullTrade): Promise<"MOVED" | "WAIT"> {
        try {
            switch (trade.stage) {
                case "CREATED":
                    return await this.step_created(trade);
                case "RESERVED":
                    return await this.step_reserved(trade);
                case "ORDERING":
                    return await this.step_ordering(trade);
                case "HEDGED":
                    return await this.step_hedged(trade);
                case "SUBMITTING":
                    return await this.step_submitting(trade);
                default:
                    throw new Error(`trade ${trade.id} is already ${trade.stage}`);
            }
        } catch (err) {
            if (err instanceof TradeMovedError) return "MOVED";
            if (is_simulated_crash(err)) throw err;
            const nothing_sent = trade.stage === "CREATED" || trade.stage === "RESERVED";
            if (nothing_sent || err instanceof TradeError) {
                return this.undo_quietly(trade, as_trade_error(err));
            }
            // An outside service did not answer. The trade stays where it is.
            console.error(`[trade] ${trade.id} is waiting at ${trade.stage}`, err);
            return "WAIT";
        }
    }

    private async undo_quietly(trade: FullTrade, err: TradeError): Promise<"MOVED" | "WAIT"> {
        try {
            await this.undo(trade, err);
        } catch (undo_err) {
            if (is_simulated_crash(undo_err)) throw undo_err;
            if (undo_err instanceof TradeMovedError) return "MOVED";
            console.error(`[trade] could not undo ${trade.id}, will retry`, undo_err);
            return "WAIT";
        }
        return "MOVED";
    }

    // ───────────────── Steps ─────────────────

    private async step_created(trade: FullTrade): Promise<"MOVED"> {
        this.assert_not_stale(trade);
        const market = await this.load_market(trade.marketId, trade.outcome);
        const price = await this.reference_price(market.tokenId, trade.side);
        if (!trade.hedged) {
            await prisma.$transaction((tx) =>
                this.move(tx, trade, {
                    stage: "HEDGED",
                    filledShares: trade.requestedShares,
                    userPriceCents: user_price(price, trade.side),
                }),
            );
            return "MOVED";
        }
        await prisma.$transaction(async (tx) => {
            await this.move(tx, trade, { stage: "RESERVED" });
            // Reserve twice at most: the second pass leaves enough for a new
            // order when the rest would be below Polymarket's $1 minimum.
            const got = await reserve_spare(tx, trade.id, trade, trade.requestedShares);
            const rest = trade.requestedShares - got;
            if (rest > 0 && rest * price < POLYMARKET_MIN_CENTS && got > 0) {
                const smallest_order = Math.ceil(POLYMARKET_MIN_CENTS / price);
                await close_reservations(tx, trade.id, "RELEASED");
                await tx.spareReservation.deleteMany({ where: { tradeId: trade.id } });
                await reserve_spare(tx, trade.id, trade, trade.requestedShares - smallest_order);
            }
        });
        this.checkpoint("reserved");
        return "MOVED";
    }

    private async step_reserved(trade: FullTrade): Promise<"MOVED" | "WAIT"> {
        this.assert_not_stale(trade);
        const needed = trade.requestedShares - reserved_shares(trade);
        if (needed === 0) {
            await prisma.$transaction((tx) => this.move_to_hedged(tx, trade, 0, null));
            return "MOVED";
        }
        const market = await this.load_market(trade.marketId, trade.outcome);
        const limit = await this.reference_price(market.tokenId, trade.side);
        const prepared = await this.deps.poly.prepare_market_order({
            tokenId: market.tokenId,
            side: trade.side,
            sizeShares: needed,
            priceCents: limit,
            tickSize: market.tickSize,
            negRisk: market.negRisk,
        });
        const order = await prisma.$transaction(async (tx) => {
            await this.move(tx, trade, { stage: "ORDERING" });
            return tx.polymarketOrder.create({
                data: {
                    orderId: prepared.orderId,
                    marketId: trade.marketId,
                    tradeId: trade.id,
                    tokenId: market.tokenId,
                    side: trade.side,
                    outcome: trade.outcome,
                    requestedShares: needed,
                    limitCents: limit,
                },
            });
        });
        this.checkpoint("order_saved");
        if (!(await claim_send(order.id))) return "MOVED";
        this.checkpoint("send_claimed");
        const outcome = await send_order(
            this.deps.poly,
            order,
            prepared,
            ENV.SERVER_TRADE_HEDGE_TIMEOUT_MS,
        );
        this.checkpoint("order_sent");
        return this.apply_order_outcome(await this.load(trade.id), outcome);
    }

    /** The order was saved earlier. Never send it again, only look it up. */
    private async step_ordering(trade: FullTrade): Promise<"MOVED" | "WAIT"> {
        const order = trade.order;
        if (!order) throw new Error(`trade ${trade.id} has no order`);
        if (!order.postedAt) {
            if (!this.is_unsent_too_long(trade)) return "WAIT";
            throw interrupted();
        }
        const outcome = await look_up_order(this.deps.poly, order, this.now());
        return this.apply_order_outcome(trade, outcome);
    }

    private async apply_order_outcome(
        trade: FullTrade,
        outcome: OrderOutcome,
    ): Promise<"MOVED" | "WAIT"> {
        if (trade.stage !== "ORDERING" || !trade.order) return "MOVED";
        if (outcome.kind === "WAIT") return "WAIT";
        if (outcome.kind === "REVIEW") {
            await prisma.$transaction((tx) =>
                this.move(tx, trade, { stage: "NEEDS_REVIEW", failureMessage: outcome.reason }),
            );
            await pause_market(trade.marketId, "trade-review", outcome.reason, {
                tradeId: trade.id,
            });
            return "MOVED";
        }
        await this.settle(trade, trade.order, outcome);
        this.checkpoint("order_settled");
        return "MOVED";
    }

    private async settle(
        trade: FullTrade,
        order: PolymarketOrder,
        outcome: Extract<OrderOutcome, { kind: "SETTLED" }>,
    ): Promise<void> {
        const whole = Number(outcome.filledMicro / MICRO_PER_SHARE);
        const reserved = reserved_shares(trade);
        await prisma.$transaction(async (tx) => {
            await tx.polymarketOrder.update({
                where: { id: order.id },
                data: {
                    status: "SETTLED",
                    filledMicro: outcome.filledMicro,
                    avgPriceCents: outcome.avgPriceCents,
                    settledAt: new Date(),
                },
            });
            if (whole + reserved > 0) {
                await this.move_to_hedged(tx, trade, whole, outcome.avgPriceCents);
                return;
            }
            const why = outcome.reason ?? "no shares available";
            await this.move_to_failed(
                tx,
                trade,
                new TradeError("TRADE_UNAVAILABLE", 503, `polymarket filled 0 shares: ${why}`),
            );
        });
    }

    private async step_hedged(trade: FullTrade): Promise<"MOVED" | "WAIT"> {
        if (this.now() - trade.createdAt.getTime() > FINISH_LIMIT_MS) throw interrupted();
        const shares = trade.filledShares!;
        const price = trade.userPriceCents!;
        if (trade.side === "SELL") {
            await this.deps.preflight.assert_treasury_can_cover(shares, price);
        }
        const market = await prisma.market.findUniqueOrThrow({ where: { id: trade.marketId } });
        const prepared = await this.deps.solana.prepare({
            userId: trade.userId,
            marketPda: market.solanaMarketPda!,
            side: trade.side,
            outcome: trade.outcome,
            priceCents: price,
            sizeShares: shares,
            nonceHex: trade.nonce,
        });
        await prisma.$transaction(async (tx) => {
            await this.move(tx, trade, {
                stage: "SUBMITTING",
                solanaTxSig: prepared.txSignature,
                solanaLastValidBlockHeight: BigInt(prepared.lastValidBlockHeight),
                solanaAttempts: { increment: 1 },
            });
            const quote = {
                marketId: trade.marketId,
                side: trade.side,
                outcome: trade.outcome,
                price,
                size: shares,
                expiresAt: prepared.quoteExpiresAt,
                signature: prepared.quoteSignature,
            };
            await tx.quote.upsert({
                where: { nonce: trade.nonce },
                create: { nonce: trade.nonce, ...quote },
                update: quote,
            });
        });
        this.checkpoint("solana_saved");
        const sent = await this.deps.solana.send(prepared.rawTransaction);
        this.checkpoint("solana_sent");
        const current = await this.load(trade.id);
        if (sent.kind !== "REJECTED" || current.solanaTxSig !== prepared.txSignature)
            return "MOVED";
        console.warn(`[trade] solana refused ${trade.id}: ${sent.reason}`);
        return this.after_not_landed(current, sent.reason ?? "refused");
    }

    private async step_submitting(trade: FullTrade): Promise<"MOVED" | "WAIT"> {
        const check = await this.deps.solana.check({
            nonceHex: trade.nonce,
            txSignature: trade.solanaTxSig!,
            lastValidBlockHeight: Number(trade.solanaLastValidBlockHeight),
        });
        if (check.state === "UNKNOWN") return "WAIT";
        if (check.state === "NOT_LANDED") {
            return this.after_not_landed(trade, "transaction did not land");
        }
        await this.complete(trade, check.txSignature);
        this.checkpoint("completed");
        return "MOVED";
    }

    /** Safe to try again: the nonce lets at most one attempt succeed. */
    private async after_not_landed(trade: FullTrade, reason: string): Promise<"MOVED" | "WAIT"> {
        if (trade.stage !== "SUBMITTING") return "MOVED";
        const is_fresh = this.now() - trade.createdAt.getTime() <= FINISH_LIMIT_MS;
        if (is_fresh && trade.solanaAttempts < ENV.SERVER_TRADE_SOLANA_RETRY_ATTEMPTS) {
            await sleep(ENV.SERVER_TRADE_SOLANA_RETRY_BACKOFF_MS);
            await prisma.$transaction((tx) => this.move(tx, trade, { stage: "HEDGED" }));
            return "MOVED";
        }
        return this.undo_quietly(trade, solana_error(reason));
    }

    // ───────────────── Endings ─────────────────

    private async complete(trade: FullTrade, tx_signature: string): Promise<void> {
        const finish = () =>
            prisma.$transaction(async (tx) => {
                await this.move(tx, trade, {
                    stage: "COMPLETED",
                    solanaTxSig: tx_signature,
                    completedAt: new Date(),
                });
                await tx.quote.update({ where: { nonce: trade.nonce }, data: { consumed: true } });
                // The hedger may have seen the Solana event and saved it first.
                const fill = await tx.fill.upsert({
                    where: { nonce: trade.nonce },
                    update: {},
                    create: {
                        userId: trade.userId,
                        marketId: trade.marketId,
                        side: trade.side,
                        outcome: trade.outcome,
                        price: trade.userPriceCents!,
                        size: trade.filledShares!,
                        solanaTxSig: tx_signature,
                        nonce: trade.nonce,
                    },
                });
                await tx.trade.update({ where: { id: trade.id }, data: { fillId: fill.id } });
                await close_reservations(tx, trade.id, "USED");
                if (!trade.hedged) return;
                await tx.hedge.upsert({
                    where: { fillId: fill.id },
                    update: {},
                    create: {
                        fillId: fill.id,
                        polymarketOrderId: trade.order?.orderId ?? null,
                        polymarketTokenId:
                            trade.order?.tokenId ??
                            trade.reservations[0]?.inventory.polymarketTokenId,
                        polymarketSide: trade.side,
                        requestedSize: trade.requestedShares,
                        filledSize: trade.filledShares!,
                        avgPrice: trade.hedgeAvgCents,
                        status: "FILLED",
                        completedAt: new Date(),
                    },
                });
                // A better price can buy more shares than the user asked for.
                const extra =
                    reserved_shares(trade) + whole_shares(trade.order) - trade.filledShares!;
                if (trade.order) {
                    await add_spare(
                        tx,
                        trade.order,
                        extra,
                        "OTHER",
                        "extra shares from a better price",
                    );
                }
            });
        try {
            await finish();
        } catch (err) {
            // Lost a race to save the fill. It exists now, so once more works.
            if (!is_duplicate(err)) throw err;
            await finish();
        }
    }

    /** Ends a trade that did not reach Solana. No share is lost. */
    private async undo(trade: FullTrade, err: TradeError): Promise<void> {
        await prisma.$transaction(async (tx) => {
            await this.move_to_failed(tx, trade, err);
            if (!trade.order) return;
            if (trade.order.status === "OPEN") {
                // Only an order that was never sent may be dropped.
                const dropped = await tx.polymarketOrder.updateMany({
                    where: { id: trade.order.id, status: "OPEN", postedAt: null },
                    data: { status: "SETTLED", settledAt: new Date() },
                });
                if (dropped.count !== 1) throw new TradeMovedError();
                return;
            }
            const shares = whole_shares(trade.order);
            await add_spare(tx, trade.order, shares, "SOLANA_FAILED_AFTER_HEDGE", err.message);
        });
        this.checkpoint("undone");
    }

    private async move_to_hedged(
        tx: Tx,
        trade: FullTrade,
        new_shares: number,
        new_avg_cents: number | null,
    ): Promise<void> {
        const reserved = reserved_shares(trade);
        let cost = new_shares * (new_avg_cents ?? 0);
        for (const r of trade.reservations) cost += r.shares * r.inventory.avgPriceCents;
        const avg = Math.round(cost / (reserved + new_shares));
        await this.move(tx, trade, {
            stage: "HEDGED",
            filledShares: Math.min(trade.requestedShares, reserved + new_shares),
            hedgeAvgCents: avg,
            userPriceCents: user_price(avg, trade.side),
        });
    }

    private async move_to_failed(tx: Tx, trade: FullTrade, err: TradeError): Promise<void> {
        await this.move(tx, trade, {
            stage: "FAILED",
            failureCode: err.code,
            failureStatus: err.status,
            failureMessage: err.message.slice(0, 500),
            completedAt: new Date(),
        });
        await close_reservations(tx, trade.id, "RELEASED");
    }

    /** Saves a change, but only if nobody else changed the trade first. */
    private async move(tx: Tx, trade: Trade, data: Prisma.TradeUpdateManyMutationInput) {
        const moved = await tx.trade.updateMany({
            where: { id: trade.id, version: trade.version },
            data: { ...data, version: trade.version + 1 },
        });
        if (moved.count !== 1) throw new TradeMovedError();
    }

    // ───────────────── Reading ─────────────────

    private async load(trade_id: string): Promise<FullTrade> {
        return prisma.trade.findUniqueOrThrow({
            where: { id: trade_id },
            include: {
                order: true,
                reservations: {
                    where: { status: { not: "RELEASED" } },
                    include: { inventory: true },
                },
            },
        });
    }

    private find_by_request(user_id: string, request_id: string): Promise<Trade | null> {
        return prisma.trade.findUnique({
            where: { userId_requestId: { userId: user_id, requestId: request_id } },
        });
    }

    private view(trade: FullTrade): TradeView {
        if (trade.stage === "COMPLETED") return { state: "COMPLETED", result: to_result(trade) };
        if (trade.stage !== "FAILED") return { state: "PENDING", requestId: trade.requestId };
        return {
            state: "FAILED",
            requestId: trade.requestId,
            code: trade.failureCode ?? "TRADE_UNAVAILABLE",
            status: trade.failureStatus ?? 503,
            message: trade.failureMessage ?? "trade failed",
        };
    }

    private async reference_price(token_id: string, side: Side): Promise<number> {
        const top = await this.deps.poly.get_top_of_book(token_id);
        const price = side === "BUY" ? top.bestAskCents : top.bestBidCents;
        if (price === null || price < 1 || price > 99) {
            throw new TradeError(
                "STALE_BOOK",
                503,
                "polymarket has no usable price for this trade",
            );
        }
        return price;
    }

    private is_unsent_too_long(trade: Trade): boolean {
        return this.now() - trade.updatedAt.getTime() > UNSENT_LIMIT_MS;
    }

    private assert_not_stale(trade: Trade): void {
        if (this.is_unsent_too_long(trade)) throw interrupted();
    }

    private checkpoint(point: Checkpoint): void {
        this.deps.on_checkpoint?.(point);
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now();
    }
}

// ───────────────── Small helpers ─────────────────

/** Thrown by tests in place of a real process crash. Never handled here. */
export class SimulatedCrash extends Error {}

function is_simulated_crash(err: unknown): boolean {
    return err instanceof SimulatedCrash;
}

function is_duplicate(err: unknown): boolean {
    return (err as { code?: string } | null)?.code === "P2002";
}

function interrupted(): TradeError {
    return new TradeError(
        "TRADE_UNAVAILABLE",
        503,
        "the trade was interrupted and has been cancelled. You were not charged",
    );
}

function as_trade_error(err: unknown): TradeError {
    if (err instanceof TradeError) return err;
    console.error("[trade] cancelled before anything was sent", err);
    return new TradeError("TRADE_UNAVAILABLE", 503, "trade could not be started");
}

function solana_error(reason: string): TradeError {
    const is_funds = /insufficient funds|insufficient lamports/i.test(reason);
    const code: TradeErrorCode = is_funds ? "INSUFFICIENT_USDC" : "TRADE_UNAVAILABLE";
    const message = is_funds
        ? "not enough USDC in your wallet for this trade"
        : `solana did not accept the trade: ${reason}`;
    return new TradeError(code, is_funds ? 402 : 503, message);
}

/** The nonce depends on the user too, so users cannot clash on a request id. */
function derive_nonce(user_id: string, request_id: string): string {
    const hash = createHash("sha256").update(`${user_id}:${request_id}`).digest();
    return hash.subarray(0, 16).toString("hex");
}

function reserved_shares(trade: FullTrade): number {
    return trade.reservations.reduce((sum, r) => sum + r.shares, 0);
}

function whole_shares(order: PolymarketOrder | null): number {
    return order ? Number(order.filledMicro / MICRO_PER_SHARE) : 0;
}

/** BUY: the user pays more than we paid. SELL: the user gets less. */
function user_price(cents: number, side: Side): number {
    const spread = ENV.SERVER_QUOTE_SPREAD_CENTS;
    return Math.min(99, Math.max(1, side === "BUY" ? cents + spread : cents - spread));
}

function to_result(trade: FullTrade): TradeResult {
    const shares = trade.filledShares!;
    const price = trade.userPriceCents!;
    return {
        txSignature: trade.solanaTxSig!,
        polymarketOrderId: trade.order?.orderId ?? (trade.hedged ? "netted" : "no-hedge"),
        filledShares: shares,
        pricePaidCents: price,
        totalUsd: Math.round(shares * price) / 100,
        requestId: trade.requestId,
        nettedFromInventory: trade.reservations.length > 0,
    };
}
