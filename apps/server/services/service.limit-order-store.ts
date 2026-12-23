import { prisma } from "@solmarket/database";
import type { LimitOrderCloseReason, Outcome, Side } from "@solmarket/database";
import { WAITING_STATUSES } from "./service.order-holds";
import type { OrderWithMarket, WaitReason } from "./service.limit-order-view";

const HISTORY_LIMIT = 100;

const WITH_MARKET = {
    market: { include: { polymarket: true, exposure: { select: { paused: true } } } },
} as const;

export interface NewLimitOrder {
    userId: string;
    marketId: string;
    side: Side;
    outcome: Outcome;
    limitPriceCents: number;
    size: number;
    expiresAt: Date | null;
    requestId: string;
}

/**
 * All database writes for limit orders. The rules that keep a fill from
 * counting twice live here:
 *
 *  1. begin_fill writes `pendingNonce` only if it is empty. One winner.
 *  2. close and cancel only touch orders with an empty `pendingNonce`.
 *  3. settle_fill flips the execution PENDING -> final first, and does the
 *     order update only if it was the one that flipped it.
 *
 * Each is one conditional write, so this stays correct with several server
 * processes and after a crash.
 */
export default class LimitOrderStore {
    public async create(input: NewLimitOrder): Promise<OrderWithMarket> {
        return prisma.limitOrder.create({ data: input, include: WITH_MARKET });
    }

    public async find_by_request(user_id: string, request_id: string) {
        return prisma.limitOrder.findUnique({
            where: { userId_requestId: { userId: user_id, requestId: request_id } },
            include: WITH_MARKET,
        });
    }

    public async get(order_id: string) {
        return prisma.limitOrder.findUnique({ where: { id: order_id }, include: WITH_MARKET });
    }

    public async count_waiting(user_id: string): Promise<number> {
        return prisma.limitOrder.count({
            where: { userId: user_id, status: { in: WAITING_STATUSES } },
        });
    }

    public async list_waiting(user_id?: string) {
        return prisma.limitOrder.findMany({
            where: { userId: user_id, status: { in: WAITING_STATUSES } },
            orderBy: { createdAt: "asc" },
            include: WITH_MARKET,
        });
    }

    public async list_closed(user_id: string) {
        return prisma.limitOrder.findMany({
            where: { userId: user_id, status: { notIn: WAITING_STATUSES } },
            orderBy: { closedAt: "desc" },
            take: HISTORY_LIMIT,
            include: WITH_MARKET,
        });
    }

    /** Starts a fill. False = the order changed or someone else got it. */
    public async begin_fill(args: {
        orderId: string;
        expectedFilled: number;
        nonce: string;
        size: number;
        priceCents: number;
        quoteExpiresAt: Date;
    }): Promise<boolean> {
        return prisma.$transaction(async (tx) => {
            const claimed = await tx.limitOrder.updateMany({
                where: {
                    id: args.orderId,
                    status: { in: WAITING_STATUSES },
                    pendingNonce: null,
                    cancelRequestedAt: null,
                    filledSize: args.expectedFilled,
                    OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
                },
                data: { pendingNonce: args.nonce, pendingSize: args.size },
            });
            if (claimed.count !== 1) return false;
            await tx.limitOrderExecution.create({
                data: {
                    orderId: args.orderId,
                    nonce: args.nonce,
                    size: args.size,
                    priceCents: args.priceCents,
                    quoteExpiresAt: args.quoteExpiresAt,
                },
            });
            return true;
        });
    }

    /** Records the proven result of a fill. Safe to call twice: the second
     *  call changes nothing and returns null. */
    public async settle_fill(
        nonce: string,
        result: { landed: true; txSig: string } | { landed: false },
    ): Promise<{ order: OrderWithMarket; size: number; priceCents: number } | null> {
        return prisma.$transaction(async (tx) => {
            const flipped = await tx.limitOrderExecution.updateMany({
                where: { nonce, status: "PENDING" },
                data: {
                    status: result.landed ? "CONFIRMED" : "FAILED",
                    txSig: result.landed ? result.txSig : null,
                    settledAt: new Date(),
                },
            });
            if (flipped.count !== 1) return null;
            const execution = await tx.limitOrderExecution.findUniqueOrThrow({ where: { nonce } });

            // This update locks the row, so the follow-up below sees any
            // cancel request that got in before it.
            const updated = await tx.limitOrder.update({
                where: { id: execution.orderId },
                data: {
                    pendingNonce: null,
                    pendingSize: 0,
                    waitReason: result.landed ? null : ("RETRYING" satisfies WaitReason),
                    filledSize: { increment: result.landed ? execution.size : 0 },
                    filledCostCents: {
                        increment: result.landed ? execution.size * execution.priceCents : 0,
                    },
                },
            });
            const order = await tx.limitOrder.update({
                where: { id: updated.id },
                data: LimitOrderStore.state_after_fill(updated),
                include: WITH_MARKET,
            });
            return { order, size: execution.size, priceCents: execution.priceCents };
        });
    }

    private static state_after_fill(order: {
        size: number;
        filledSize: number;
        cancelRequestedAt: Date | null;
    }) {
        if (order.filledSize >= order.size) {
            return { status: "FILLED", closeReason: "FILLED", closedAt: new Date() } as const;
        }
        if (order.cancelRequestedAt) {
            return {
                status: "CANCELLED",
                closeReason: "USER_CANCELLED",
                closedAt: new Date(),
            } as const;
        }
        return { status: order.filledSize > 0 ? "PARTIALLY_FILLED" : "OPEN" } as const;
    }

    /** Closes an order that has no fill in progress. False = not closed. */
    public async close(order_id: string, reason: LimitOrderCloseReason): Promise<boolean> {
        const closed = await prisma.limitOrder.updateMany({
            where: { id: order_id, status: { in: WAITING_STATUSES }, pendingNonce: null },
            data: {
                status: reason === "USER_CANCELLED" ? "CANCELLED" : "EXPIRED",
                closeReason: reason,
                closedAt: new Date(),
            },
        });
        return closed.count === 1;
    }

    /** Asks for a cancel while a fill is in progress. */
    public async request_cancel(order_id: string): Promise<boolean> {
        const asked = await prisma.limitOrder.updateMany({
            where: {
                id: order_id,
                status: { in: WAITING_STATUSES },
                pendingNonce: { not: null },
                cancelRequestedAt: null,
            },
            data: { cancelRequestedAt: new Date() },
        });
        return asked.count === 1;
    }

    public async set_wait_reason(order_id: string, reason: WaitReason | null): Promise<boolean> {
        const changed = await prisma.limitOrder.updateMany({
            where: { id: order_id, status: { in: WAITING_STATUSES } },
            data: { waitReason: reason },
        });
        return changed.count === 1;
    }

    public async note_fill_error(nonce: string, message: string): Promise<void> {
        await prisma.limitOrderExecution.updateMany({
            where: { nonce, status: "PENDING" },
            data: { error: message.slice(0, 500) },
        });
    }

    /** Fills with no known result whose quote has already run out. */
    public async list_undecided() {
        return prisma.limitOrderExecution.findMany({
            where: { status: "PENDING", quoteExpiresAt: { lt: new Date() } },
            orderBy: { createdAt: "asc" },
            take: 50,
            include: {
                order: { select: { userId: true, marketId: true, side: true, outcome: true } },
            },
        });
    }
}

export type WaitingOrder = Awaited<ReturnType<LimitOrderStore["list_waiting"]>>[number];
export type UndecidedFill = Awaited<ReturnType<LimitOrderStore["list_undecided"]>>[number];
