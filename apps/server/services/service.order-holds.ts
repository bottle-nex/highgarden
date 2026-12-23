import { prisma } from "@solmarket/database";
import type { LimitOrder, LimitOrderStatus, Outcome } from "@solmarket/database";

export const WAITING_STATUSES: LimitOrderStatus[] = ["OPEN", "PARTIALLY_FILLED"];

type HoldFields = Pick<
    LimitOrder,
    "status" | "size" | "filledSize" | "pendingSize" | "cancelRequestedAt"
>;

/** Shares of an order that still have money or shares held for them. After a
 *  cancel request only the part being filled right now stays held. */
export function held_units(order: HoldFields): number {
    if (!WAITING_STATUSES.includes(order.status)) return 0;
    return order.cancelRequestedAt ? order.pendingSize : order.size - order.filledSize;
}

const HOLD_SELECT = {
    marketId: true,
    outcome: true,
    status: true,
    size: true,
    filledSize: true,
    pendingSize: true,
    cancelRequestedAt: true,
    limitPriceCents: true,
} as const;

/**
 * How much of a user's money and shares is reserved by waiting orders.
 *
 * Nothing moves on-chain when an order is placed. The server signs every
 * spend from the custodial wallet, so it is enough that every spend path
 * (trade, place-order, withdraw, new order) subtracts these holds first,
 * inside the user's wallet lock.
 */
export default class OrderHoldsService {
    public static async held_usdc_cents(
        user_id: string,
        exclude_order_id?: string,
    ): Promise<number> {
        const rows = await prisma.limitOrder.findMany({
            where: {
                userId: user_id,
                side: "BUY",
                status: { in: WAITING_STATUSES },
                id: exclude_order_id ? { not: exclude_order_id } : undefined,
            },
            select: HOLD_SELECT,
        });
        return rows.reduce((sum, o) => sum + held_units(o) * o.limitPriceCents, 0);
    }

    public static async held_shares(args: {
        userId: string;
        marketId: string;
        outcome: Outcome;
        excludeOrderId?: string;
    }): Promise<number> {
        const rows = await prisma.limitOrder.findMany({
            where: {
                userId: args.userId,
                marketId: args.marketId,
                outcome: args.outcome,
                side: "SELL",
                status: { in: WAITING_STATUSES },
                id: args.excludeOrderId ? { not: args.excludeOrderId } : undefined,
            },
            select: HOLD_SELECT,
        });
        return rows.reduce((sum, o) => sum + held_units(o), 0);
    }

    /** Held shares for every position, keyed `${marketId}:${outcome}`. */
    public static async held_shares_by_position(user_id: string): Promise<Map<string, number>> {
        const rows = await prisma.limitOrder.findMany({
            where: { userId: user_id, side: "SELL", status: { in: WAITING_STATUSES } },
            select: HOLD_SELECT,
        });
        const out = new Map<string, number>();
        for (const o of rows) {
            const key = `${o.marketId}:${o.outcome}`;
            out.set(key, (out.get(key) ?? 0) + held_units(o));
        }
        return out;
    }
}
