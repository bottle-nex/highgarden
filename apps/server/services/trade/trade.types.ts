import type {
    FindOrderInput,
    FindOrderResult,
    BookTop,
    MarketOrderInput,
    PreparedOrder,
    SubmitOrderResult,
} from "@solmarket/polymarket-client";
import type { Outcome, Side } from "@solmarket/database";

export interface TradeRequest {
    userId: string;
    marketDbId: string;
    side: Side;
    outcome: Outcome;
    sizeShares: number;
    /** Client id for this trade. The same id always returns the same trade. */
    requestId?: string;
}

export interface TradeResult {
    txSignature: string;
    polymarketOrderId: string;
    filledShares: number;
    pricePaidCents: number;
    totalUsd: number;
    requestId: string;
    /** True when spare shares were used for all or part of the hedge. */
    nettedFromInventory: boolean;
}

/** What the user is told about a trade. */
export type TradeView =
    | { state: "COMPLETED"; result: TradeResult }
    | { state: "PENDING"; requestId: string }
    | { state: "FAILED"; requestId: string; code: string; status: number; message: string };

/** The part of the Polymarket client the trade flow needs. */
export interface PolymarketGateway {
    can_trade(): boolean;
    get_top_of_book(_token_id: string): Promise<BookTop>;
    prepare_market_order(_input: MarketOrderInput): Promise<PreparedOrder>;
    submit_order(_prepared: PreparedOrder, _side: Side): Promise<SubmitOrderResult>;
    find_order(_input: FindOrderInput): Promise<FindOrderResult>;
    get_share_balance_micro(_token_id: string): Promise<bigint>;
}

export interface SolanaOrder {
    userId: string;
    marketPda: string;
    side: Side;
    outcome: Outcome;
    priceCents: number;
    sizeShares: number;
    nonceHex: string;
}

export interface PreparedSolanaOrder {
    txSignature: string;
    rawTransaction: Buffer;
    lastValidBlockHeight: number;
    quoteSignature: string;
    quoteExpiresAt: Date;
}

export type SolanaCheck =
    | { state: "LANDED"; txSignature: string }
    /** It did not happen and can no longer happen. */
    | { state: "NOT_LANDED" }
    | { state: "UNKNOWN" };

export interface SolanaGateway {
    prepare(_order: SolanaOrder): Promise<PreparedSolanaOrder>;
    /** REJECTED means the node refused to pass it on, so it cannot land. */
    send(
        _raw_transaction: Buffer,
    ): Promise<{ kind: "SENT" | "UNKNOWN" | "REJECTED"; reason?: string }>;
    check(_input: {
        nonceHex: string;
        txSignature: string;
        lastValidBlockHeight: number;
    }): Promise<SolanaCheck>;
    /** Total YES and NO shares users hold in this market, from the chain. */
    get_market_totals(_market_pda: string): Promise<{ yes: bigint; no: bigint }>;
}
