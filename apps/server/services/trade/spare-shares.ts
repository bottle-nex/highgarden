import type { Outcome, Prisma, Side } from "@solmarket/database";

type Tx = Prisma.TransactionClient;

export interface SpareTarget {
    marketId: string;
    side: Side;
    outcome: Outcome;
}

/**
 * Bookkeeping for spare shares (Polymarket shares no user trade is using).
 *
 *   free = shares - reservedShares - usedShares
 *
 * A trade reserves shares first. They become used when it succeeds and free
 * again when it fails. Part of a row can be reserved. Every method takes the
 * caller's transaction, so shares and trade always change together.
 */

/** Reserves up to `wanted` shares for a trade, oldest rows first. */
export async function reserve_spare(
    tx: Tx,
    trade_id: string,
    target: SpareTarget,
    wanted: number,
): Promise<number> {
    if (wanted <= 0) return 0;
    // Row locks make a second trade wait here, then read the new numbers.
    const rows = await tx.$queryRaw<{ id: string; free: number }[]>`
        SELECT "id", "shares" - "reservedShares" - "usedShares" AS "free"
        FROM "PlatformInventory"
        WHERE "marketId" = ${target.marketId}
          AND "side" = ${target.side}::"Side"
          AND "outcome" = ${target.outcome}::"Outcome"
          AND "shares" > "reservedShares" + "usedShares"
        ORDER BY "createdAt", "id"
        FOR UPDATE`;
    let left = wanted;
    for (const row of rows) {
        if (left === 0) break;
        const take = Math.min(left, row.free);
        if (take <= 0) continue;
        await tx.platformInventory.update({
            where: { id: row.id },
            data: { reservedShares: { increment: take } },
        });
        await tx.spareReservation.create({
            data: { tradeId: trade_id, inventoryId: row.id, shares: take },
        });
        left -= take;
    }
    return wanted - left;
}

/** Ends every active reservation of a trade: used on success, freed on failure. */
export async function close_reservations(
    tx: Tx,
    trade_id: string,
    outcome: "USED" | "RELEASED",
): Promise<void> {
    const active = await tx.spareReservation.findMany({
        where: { tradeId: trade_id, status: "ACTIVE" },
        orderBy: { inventoryId: "asc" },
    });
    for (const row of active) {
        await tx.platformInventory.update({
            where: { id: row.inventoryId },
            data: {
                reservedShares: { decrement: row.shares },
                ...(outcome === "USED" ? { usedShares: { increment: row.shares } } : {}),
            },
        });
        await tx.spareReservation.update({ where: { id: row.id }, data: { status: outcome } });
    }
}

/** Records shares from one order that no user received. */
export async function add_spare(
    tx: Tx,
    order: SpareTarget & { orderId: string; tokenId: string; avgPriceCents: number | null },
    shares: number,
    reason: "SOLANA_FAILED_AFTER_HEDGE" | "OTHER",
    notes: string | null,
): Promise<void> {
    if (shares <= 0) return;
    await tx.platformInventory.create({
        data: {
            marketId: order.marketId,
            polymarketOrderId: order.orderId,
            polymarketTokenId: order.tokenId,
            side: order.side,
            outcome: order.outcome,
            shares,
            avgPriceCents: order.avgPriceCents ?? 0,
            reason,
            notes: notes?.slice(0, 500) ?? null,
        },
    });
}
