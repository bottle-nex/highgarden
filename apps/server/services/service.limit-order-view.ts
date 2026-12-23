import type { LimitOrder, LimitOrderCloseReason } from "@solmarket/database";
import type { LimitOrderDTO, Outcome, Side } from "@solmarket/types";
import { held_units } from "./service.order-holds";

/** Why a waiting order could not fill the last time we tried. */
export type WaitReason =
    | "MARKET_PAUSED"
    | "NOT_ACCEPTING_ORDERS"
    | "LOW_USDC"
    | "LOW_SHARES"
    | "PLATFORM_LIMIT"
    | "RETRYING";

export type OrderWithMarket = LimitOrder & {
    market: { name: string; endAt: Date; polymarket: { imageUrl: string | null } };
};

const WAITING_TEXT: Record<WaitReason, string> = {
    MARKET_PAUSED: "The market is paused. Your order waits until it opens again.",
    NOT_ACCEPTING_ORDERS:
        "The market is not taking orders right now. Your order waits until it does.",
    LOW_USDC: "There was not enough money in your wallet to fill this order. It keeps waiting.",
    LOW_SHARES: "There were not enough shares in your wallet to fill this order. It keeps waiting.",
    PLATFORM_LIMIT: "Your price was reached, but we could not take this trade yet. We keep trying.",
    RETRYING: "The last try to fill did not go through. You were not charged. We keep trying.",
};

const BLOCKED_TEXT: Record<WaitReason, string> = {
    MARKET_PAUSED: "The market was paused.",
    NOT_ACCEPTING_ORDERS: "The market was not taking orders.",
    LOW_USDC: "There was not enough money in your wallet.",
    LOW_SHARES: "There were not enough shares in your wallet.",
    PLATFORM_LIMIT: "Your price was reached, but we could not take the trade in time.",
    RETRYING: "The last try to fill did not go through, and you were not charged for it.",
};

const CLOSED_BECAUSE: Record<LimitOrderCloseReason, string> = {
    FILLED: "it was filled",
    USER_CANCELLED: "you cancelled it",
    TIME_EXPIRED: "its end time passed",
    MARKET_ENDED: "the market ended",
    MARKET_RESOLVED: "the market was resolved",
    MARKET_CANCELLED: "the market was cancelled",
};

function avg_price(order: LimitOrder): number | null {
    if (order.filledSize <= 0) return null;
    return Math.round((order.filledCostCents / order.filledSize) * 10) / 10;
}

/** Plain-words state of an order. Shown as-is in the web app. */
export function describe_order(order: LimitOrder): string {
    const blocker = order.waitReason as WaitReason | null;
    const filled = `${order.filledSize} of ${order.size} shares filled.`;

    if (order.status === "FILLED") {
        return `All ${order.size} shares filled at ${avg_price(order)}¢ on average.`;
    }
    if (order.status === "CANCELLED") {
        return order.filledSize > 0
            ? `${filled} You cancelled the rest.`
            : "You cancelled this order. Nothing was filled.";
    }
    if (order.status === "EXPIRED") {
        const because = CLOSED_BECAUSE[order.closeReason ?? "TIME_EXPIRED"];
        if (order.filledSize > 0) return `${filled} The rest closed because ${because}.`;
        const why = blocker
            ? (BLOCKED_TEXT[blocker] ?? "")
            : `No shares were offered at your price of ${order.limitPriceCents}¢.`;
        return `Nothing was filled. ${why} The order closed because ${because}.`.trim();
    }

    if (order.cancelRequestedAt) {
        return "Cancelling. A fill is being confirmed, so the final result shows in a few seconds.";
    }
    if (blocker && WAITING_TEXT[blocker]) {
        return order.filledSize > 0 ? `${filled} ${WAITING_TEXT[blocker]}` : WAITING_TEXT[blocker];
    }
    if (order.filledSize > 0) return `${filled} The rest waits for more shares at your price.`;
    return order.side === "BUY"
        ? `Waiting for a price of ${order.limitPriceCents}¢ or lower.`
        : `Waiting for a price of ${order.limitPriceCents}¢ or higher.`;
}

export function to_order_dto(order: OrderWithMarket): LimitOrderDTO {
    const units = held_units(order);
    return {
        id: order.id,
        marketId: order.marketId,
        marketName: order.market.name,
        marketImage: order.market.polymarket.imageUrl,
        marketEndAt: order.market.endAt.toISOString(),
        side: order.side as Side,
        outcome: order.outcome as Outcome,
        limitPriceCents: order.limitPriceCents,
        size: order.size,
        filledSize: order.filledSize,
        remainingSize: order.size - order.filledSize,
        avgFillPriceCents: avg_price(order),
        heldUsd: order.side === "BUY" ? (units * order.limitPriceCents) / 100 : 0,
        heldShares: order.side === "SELL" ? units : 0,
        status: order.status,
        cancelling: order.cancelRequestedAt !== null && order.closedAt === null,
        expiresAt: order.expiresAt?.toISOString() ?? null,
        createdAt: order.createdAt.toISOString(),
        closedAt: order.closedAt?.toISOString() ?? null,
        message: describe_order(order),
    };
}
