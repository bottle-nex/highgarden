/**
 * Public types for the polymarket facade. Importable by both apps without
 * dragging in any app-specific imports (database, logger, etc.).
 */

import type { SignedOrder } from "@polymarket/clob-client-v2";

/** "BUY" / "SELL" matches @solmarket/database's Side enum so the value flows
 *  through callers unchanged. Defined locally to keep this package
 *  database-independent. */
export type OrderSide = "BUY" | "SELL";

/**
 * Top-of-book snapshot used by pricing paths. Cents are integers
 * (multiplied by 100) because every downstream price math lives in integer
 * cents to avoid floating-point drift.
 */
export interface BookTop {
  bestBidCents: number | null;
  bestAskCents: number | null;
  bestBidSize: number | null;
  bestAskSize: number | null;
}

export interface MarketOrderInput {
  tokenId: string;
  side: OrderSide;
  sizeShares: number;
  /** Worst price we accept. */
  priceCents: number;
  tickSize: string;
  negRisk: boolean;
}

/** A signed order that has not been sent. Save `orderId` before sending. */
export interface PreparedOrder {
  orderId: string;
  signed: SignedOrder;
}

/** UNKNOWN means the order may have filled. Check it with `find_order`. */
export type SubmitOrderResult =
  | { kind: "FILLED"; orderId: string; filledMicro: bigint; avgPriceCents: number }
  | { kind: "REJECTED"; reason: string }
  | { kind: "UNKNOWN"; reason: string };

export interface FindOrderInput {
  orderId: string;
  tokenId: string;
  postedAt: Date;
}

export type FindOrderResult =
  | { state: "FINAL"; filledMicro: bigint; avgPriceCents: number | null }
  /** Trades exist but the order itself is no longer listed. */
  | { state: "TRADES_ONLY"; filledMicro: bigint; avgPriceCents: number | null }
  | { state: "NOT_FINAL" }
  /** `otherOrderIds` are our other recent orders on the same token. */
  | { state: "NOT_FOUND"; otherOrderIds: string[] };

/**
 * Resolution snapshot pulled from Polymarket's gamma API.
 * `winningOutcomeIndex` is `0` for YES, `1` for NO, or `null` if the market
 * hasn't resolved or the prices are ambiguous (not unanimously 1/0).
 */
export interface GammaResolution {
  closed: boolean;
  archived: boolean;
  winningOutcomeIndex: 0 | 1 | null;
  resolvedAt: Date | null;
  outcomes: string[];
  outcomePrices: string[];
  conditionId: string | null;
  /** True for NegRisk multi-outcome markets — redemption uses a different contract. */
  negRisk: boolean;
}

/** Outcome of a Polygon `redeemPositions` attempt. Discriminated union to
 *  make caller-side branching obvious. */
export type RedeemOutcome =
  | { kind: "submitted"; txHash: string }
  | { kind: "skipped_neg_risk" }
  | { kind: "skipped_no_condition_id" }
  | { kind: "skipped_not_resolved" };
