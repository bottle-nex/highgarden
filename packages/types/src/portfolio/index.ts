import type { MarketStatus, Outcome, Side } from "../prisma/enums.prisma";

export const PROFIT_TIME_RANGES = ["1D", "1W", "1M", "ALL"] as const;
export type ProfitTimeRange = (typeof PROFIT_TIME_RANGES)[number];

/** Signed USDC cents. An incomplete summary includes realized sales and claims. */
export type ProfitLossDTO = { totalCents: number } | { totalCents: null; realizedCents: number };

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
