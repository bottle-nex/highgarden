import { sleep } from "bun";
import { prisma } from "@solmarket/database";
import type { PolymarketOrder } from "@solmarket/database";
import type { PreparedOrder } from "@solmarket/polymarket-client";
import type { PolymarketGateway } from "./trade.types";

/** How long we wait before "Polymarket has never heard of it" is trusted. */
export const NOT_FOUND_GRACE_MS = 120_000;

export const MICRO_PER_SHARE = 1_000_000n;

export type OrderOutcome =
    | { kind: "SETTLED"; filledMicro: bigint; avgPriceCents: number | null; reason?: string }
    | { kind: "WAIT" }
    /** Shares moved that no saved order explains. A person must look. */
    | { kind: "REVIEW"; reason: string };

/**
 * Takes the one and only right to send an order. The database gives it to a
 * single worker. Everyone else must ask Polymarket what happened instead.
 */
export async function claim_send(order_id: string): Promise<boolean> {
    const claimed = await prisma.polymarketOrder.updateMany({
        where: { id: order_id, status: "OPEN", postedAt: null },
        data: { postedAt: new Date() },
    });
    return claimed.count === 1;
}

/** Sends a claimed order and saves the id Polymarket used for it. */
export async function send_order(
    poly: PolymarketGateway,
    order: PolymarketOrder,
    prepared: PreparedOrder,
    timeout_ms: number,
): Promise<OrderOutcome> {
    const result = await Promise.race([
        poly.submit_order(prepared, order.side),
        sleep(timeout_ms).then(() => ({ kind: "UNKNOWN" as const, reason: "timeout" })),
    ]);
    if (result.kind === "UNKNOWN") {
        console.warn(`[trade] order ${order.orderId} has no clear answer yet: ${result.reason}`);
        return { kind: "WAIT" };
    }
    if (result.kind === "REJECTED") {
        return { kind: "SETTLED", filledMicro: 0n, avgPriceCents: null, reason: result.reason };
    }
    if (result.orderId.toLowerCase() !== order.orderId.toLowerCase()) {
        console.error(`[trade] polymarket id ${result.orderId} differs from ours ${order.orderId}`);
        await prisma.polymarketOrder.update({
            where: { id: order.id },
            data: { orderId: result.orderId },
        });
    }
    return {
        kind: "SETTLED",
        filledMicro: result.filledMicro,
        avgPriceCents: result.avgPriceCents,
    };
}

/** Asks Polymarket for the truth about an order that was already sent. */
export async function look_up_order(
    poly: PolymarketGateway,
    order: PolymarketOrder,
    now: number,
): Promise<OrderOutcome> {
    if (!order.postedAt) throw new Error(`order ${order.id} was never sent`);
    const found = await poly.find_order({
        orderId: order.orderId,
        tokenId: order.tokenId,
        postedAt: order.postedAt,
    });
    if (found.state === "FINAL") {
        return {
            kind: "SETTLED",
            filledMicro: found.filledMicro,
            avgPriceCents: found.avgPriceCents,
        };
    }
    if (found.state === "NOT_FINAL") return { kind: "WAIT" };
    if (now - order.postedAt.getTime() < NOT_FOUND_GRACE_MS) return { kind: "WAIT" };
    if (found.state === "TRADES_ONLY") {
        return {
            kind: "SETTLED",
            filledMicro: found.filledMicro,
            avgPriceCents: found.avgPriceCents,
        };
    }
    const strangers = await find_strangers(found.otherOrderIds);
    if (strangers.length > 0) {
        return {
            kind: "REVIEW",
            reason: `order not found, but unknown orders traded: ${strangers.join(", ")}`,
        };
    }
    return { kind: "SETTLED", filledMicro: 0n, avgPriceCents: null, reason: "order never filled" };
}

async function find_strangers(order_ids: string[]): Promise<string[]> {
    if (order_ids.length === 0) return [];
    const known = await prisma.polymarketOrder.findMany({
        where: { orderId: { in: order_ids } },
        select: { orderId: true },
    });
    const known_ids = new Set(known.map((o) => o.orderId));
    return order_ids.filter((id) => !known_ids.has(id));
}
