import type { MarketStatus, Outcome, Side } from "../prisma/enums.prisma";

export const PROFIT_TIME_RANGES = ["1D", "1W", "1M", "ALL"] as const;
export type ProfitTimeRange = (typeof PROFIT_TIME_RANGES)[number];

export interface ProfitLossDTO {
  /** Signed USDC cents. Null when a required position price is unavailable. */
  totalCents: number | null;
}

export type PositionStatus = "OPEN" | "WON" | "LOST";

export interface PositionDTO {
  marketId: string;
  marketName: string;
  marketImage: string | null;
  marketStatus: MarketStatus;
  winningOutcome: Outcome | null;
  endAt: string;
  outcome: Outcome;
  shares: number;
  avgCostCents: number;
  currentPriceCents: number | null;
  tradedUsd: number;
  toWinUsd: number;
  valueUsd: number;
  status: PositionStatus;
  claimableUsd: number;
}

export interface FillDTO {
  id: string;
  marketId: string;
  marketName: string;
  side: Side;
  outcome: Outcome;
  priceCents: number;
  size: number;
  txSig: string;
  createdAt: string;
}
