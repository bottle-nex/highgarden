import type { Outcome, Side } from "../prisma/enums.prisma";

export type LimitOrderStatus = "OPEN" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED" | "EXPIRED";

/** Largest order we accept, in whole shares. */
export const LIMIT_ORDER_MAX_SHARES = 100_000;
/** Smallest order value in cents. Polymarket rejects anything under $1. */
export const LIMIT_ORDER_MIN_VALUE_CENTS = 100;

/** Served by /api/v1/orders and pushed over the socket on every change. */
export interface LimitOrderDTO {
  id: string;
  marketId: string;
  marketName: string;
  marketImage: string | null;
  marketEndAt: string;
  side: Side;
  outcome: Outcome;
  /** Worst price the user accepts, in cents, with fees included. */
  limitPriceCents: number;
  size: number;
  filledSize: number;
  remainingSize: number;
  /** Average price of the filled part. Null when nothing is filled. */
  avgFillPriceCents: number | null;
  /** Money held for this order (BUY only). */
  heldUsd: number;
  /** Shares held for this order (SELL only). */
  heldShares: number;
  status: LimitOrderStatus;
  /** True when the user cancelled while a fill was still being confirmed. */
  cancelling: boolean;
  /** Null = the order lasts until the market ends. */
  expiresAt: string | null;
  createdAt: string;
  closedAt: string | null;
  /** Plain-words explanation of the current state, ready to show. */
  message: string;
}

/** Body of POST /api/v1/orders. */
export interface PlaceLimitOrderBody {
  marketId: string;
  side: "BUY" | "SELL";
  outcome: "YES" | "NO";
  priceCents: number;
  size: number;
  /** ISO time. Leave out to keep the order until the market ends. */
  expiresAt?: string;
  /** Client-made id. Sending the same id twice returns the same order. */
  requestId: string;
}

/** Pushed to the owner's sockets when one of their orders changes. */
export interface OrderUpdatePayload {
  order: LimitOrderDTO;
  /** Set when this update was caused by a fill. */
  fill: { size: number; priceCents: number } | null;
}

export function is_order_waiting(order: Pick<LimitOrderDTO, "status">): boolean {
  return order.status === "OPEN" || order.status === "PARTIALLY_FILLED";
}
