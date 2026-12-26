import { prisma } from "@solmarket/database";
import type { PolymarketOrder } from "@solmarket/database";
import { ENV } from "../../config/config.env";
import { pause_market } from "./hedger-events";
import {
    MICRO_PER_SHARE,
    claim_send,
    look_up_order,
    send_order,
    type OrderOutcome,
} from "./polymarket-orders";
import type { PolymarketGateway } from "./trade.types";

/** A sale that was saved but not sent for this long was interrupted. */
const UNSENT_LIMIT_MS = 30_000;

/**
 * Sells old spare shares back to Polymarket. Follows the same rules as a
 * trade: reserve, save the order, send once, look up unclear results. Only
 * the shares that really sold are marked as used.
 */
export default class SpareSeller {
    private readonly poly: PolymarketGateway;
    private readonly now: () => number;

    constructor(poly: PolymarketGateway, now: () => number = Date.now) {
        this.poly = poly;
        this.now = now;
    }

    public async sell_old_spares(): Promise<void> {
        const cutoff = new Date(this.now() - ENV.SERVER_SPARE_SALE_AFTER_HOURS * 3_600_000);
        const rows = await prisma.platformInventory.findMany({
            where: {
                createdAt: { lt: cutoff },
                usedShares: { lt: prisma.platformInventory.fields.shares },
                market: { status: "OPEN", hedgingEnabled: true },
                saleOrders: { none: { status: "OPEN" } },
            },
            orderBy: { createdAt: "asc" },
        });
        let budget = ENV.SERVER_SPARE_SALE_MAX_SHARES;
        for (const row of rows) {
            if (budget <= 0) break;
            const free = row.shares - row.reservedShares - row.usedShares;
            const shares = Math.min(free, budget);
            if (shares <= 0) continue;
            try {
                if (await this.sell(row.id, shares)) budget -= shares;
            } catch (err) {
                console.error(`[spare-seller] could not sell row ${row.id}`, err);
            }
        }
    }

    /** Finishes sales left open by a crash or an unclear answer. */
    public async finish_open_sales(): Promise<void> {
        const open = await prisma.polymarketOrder.findMany({
            where: { status: "OPEN", tradeId: null },
        });
        for (const order of open) {
            try {
                await this.finish(order);
            } catch (err) {
                console.error(`[spare-seller] could not check order ${order.orderId}`, err);
            }
        }
    }

    private async sell(row_id: string, shares: number): Promise<boolean> {
        const row = await prisma.platformInventory.findUniqueOrThrow({
            where: { id: row_id },
            include: { market: { include: { polymarket: true, exposure: true } } },
        });
        if (row.market.exposure?.paused || !row.market.polymarket) return false;
        // We own these shares, so sell them. If we sold too many, buy back.
        const side = row.side === "BUY" ? "SELL" : "BUY";
        const top = await this.poly.get_top_of_book(row.polymarketTokenId);
        const price = side === "BUY" ? top.bestAskCents : top.bestBidCents;
        if (price === null || price < 1 || price > 99 || shares * price < 100) return false;

        const prepared = await this.poly.prepare_market_order({
            tokenId: row.polymarketTokenId,
            side,
            sizeShares: shares,
            priceCents: price,
            tickSize: row.market.polymarket.tickSize,
            negRisk: row.market.polymarket.negRisk,
        });
        const order = await prisma.$transaction(async (tx) => {
            const reserved = await tx.platformInventory.updateMany({
                where: {
                    id: row.id,
                    reservedShares: row.reservedShares,
                    usedShares: row.usedShares,
                },
                data: { reservedShares: { increment: shares } },
            });
            // A trade took shares from this row in the meantime. Try later.
            if (reserved.count !== 1) return null;
            return tx.polymarketOrder.create({
                data: {
                    orderId: prepared.orderId,
                    marketId: row.marketId,
                    inventoryId: row.id,
                    tokenId: row.polymarketTokenId,
                    side,
                    outcome: row.outcome,
                    requestedShares: shares,
                    limitCents: price,
                },
            });
        });
        if (!order || !(await claim_send(order.id))) return false;
        const outcome = await send_order(
            this.poly,
            order,
            prepared,
            ENV.SERVER_TRADE_HEDGE_TIMEOUT_MS,
        );
        const saved = await prisma.polymarketOrder.findUniqueOrThrow({ where: { id: order.id } });
        await this.apply(saved, outcome);
        return true;
    }

    private async finish(order: PolymarketOrder): Promise<void> {
        if (order.postedAt) {
            await this.apply(order, await look_up_order(this.poly, order, this.now()));
            return;
        }
        if (this.now() - order.createdAt.getTime() < UNSENT_LIMIT_MS) return;
        await this.apply(order, { kind: "SETTLED", filledMicro: 0n, avgPriceCents: null });
    }

    private async apply(order: PolymarketOrder, outcome: OrderOutcome): Promise<void> {
        if (outcome.kind === "WAIT") return;
        if (outcome.kind === "REVIEW") {
            const market = await prisma.exposure.findUnique({
                where: { marketId: order.marketId },
            });
            if (market?.paused) return;
            await pause_market(order.marketId, "spare-sale-review", outcome.reason, {
                orderId: order.orderId,
            });
            return;
        }
        // Buying back can fill a little more than asked at a better price. The
        // exact amount stays on the order, so the records still add up.
        const filled = Number(outcome.filledMicro / MICRO_PER_SHARE);
        const sold = Math.min(filled, order.requestedShares);
        await prisma.$transaction(async (tx) => {
            const settled = await tx.polymarketOrder.updateMany({
                // postedAt must not have changed: an unsent sale may only be
                // dropped if nobody sent it in the meantime.
                where: { id: order.id, status: "OPEN", postedAt: order.postedAt },
                data: {
                    status: "SETTLED",
                    filledMicro: outcome.filledMicro,
                    avgPriceCents: outcome.avgPriceCents,
                    settledAt: new Date(),
                },
            });
            if (settled.count !== 1) return;
            const row = await tx.platformInventory.update({
                where: { id: order.inventoryId! },
                data: {
                    reservedShares: { decrement: order.requestedShares },
                    usedShares: { increment: sold },
                    ...(sold > 0 ? { liquidateOrderId: order.orderId } : {}),
                },
            });
            if (row.usedShares === row.shares && sold > 0) {
                await tx.platformInventory.update({
                    where: { id: row.id },
                    data: { liquidatedAt: new Date() },
                });
            }
        });
    }
}
