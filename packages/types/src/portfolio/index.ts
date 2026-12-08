import type { MarketStatus, Outcome, Side } from "../prisma/enums.prisma";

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

export type WithdrawalStatus = "PROCESSING" | "COMPLETED" | "FAILED";

export type WithdrawalFailure =
  | "USER_NO_WALLET"
  | "NO_USDC_ACCOUNT"
  | "INSUFFICIENT_BALANCE"
  | "PREPARATION_FAILED"
  | "TRANSACTION_FAILED"
  | "EXPIRED";

export interface WithdrawalDTO {
  id: string;
  destination: string;
  /** Decimal USDC amount with six fractional digits. */
  amount: string;
  status: WithdrawalStatus;
  failureCode: WithdrawalFailure | null;
  txSignature: string | null;
  genesisHash: string | null;
  createdAt: string;
}
