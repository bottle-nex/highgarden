import { prisma } from "@solmarket/database";
import {
    type FillDTO,
    type PositionDTO,
    type PositionStatus,
    type PriceHistoryPoint,
    type ProfitLossDTO,
    type ProfitTimeRange,
    Outcome,
    MarketStatus,
} from "@solmarket/types";
import { services } from "../index";
import { ENV } from "../config/config.env";
import { fetch_polymarket_fallback } from "../polymarket/orderbook";

const FILL_HISTORY_LIMIT = 100;
const DAY_MS = 86_400_000;
const RANGE_DAYS: Record<Exclude<ProfitTimeRange, "ALL">, number> = {
    "1D": 1,
    "1W": 7,
    "1M": 30,
};
const OPENING_PRICE_LOOKBACK_SECONDS = (7 * DAY_MS) / 1_000;
const PRICE_LOOKUP_CONCURRENCY = 6;

interface FillRow {
    id: string;
    marketId: string;
    side: "BUY" | "SELL";
    outcome: "YES" | "NO";
    price: number;
    size: number;
    solanaTxSig: string;
    createdAt: Date;
    market: {
        id: string;
        name: string;
        status: "OPEN" | "PAUSED" | "RESOLVED" | "CANCELLED";
        winningOutcome: "YES" | "NO" | null;
        endAt: Date;
        polymarket: {
            yesTokenId: string;
            noTokenId: string;
            imageUrl: string | null;
        };
    };
}

interface OutcomeAggregate {
    shares: number;
    avgCostCents: number;
}

interface PortfolioHolding {
    market: Pick<FillRow["market"], "status" | "winningOutcome"> & {
        resolvedAt: Date | null;
    };
    outcome: FillRow["outcome"];
    tokenId: string;
    openingShares: number;
    openingCostCents: number;
    shares: number;
    costCents: number;
    claimedInRange: boolean;
}

export default class PortfolioService {
    public async list_positions(user_id: string): Promise<PositionDTO[]> {
        const fills = await PortfolioService.fetch_user_fills(user_id);
        const grouped = PortfolioService.group_by_market(fills);
        // Pre-fetch every (market, outcome) the user has already claimed
        // so we can hide those rows below. One query for the whole
        // portfolio — cheaper than checking on-chain UserPosition per
        // resolved market, and authoritative because we write the row
        // synchronously inside the claim service after the on-chain tx.
        const claimed = await PortfolioService.fetch_claimed_keys(user_id);

        const ranked: { dto: PositionDTO; last_fill_at: number }[] = [];
        for (const [, market_fills] of grouped) {
            const first = market_fills[0]!;
            const yes_agg = PortfolioService.aggregate_outcome(market_fills, "YES");
            const no_agg = PortfolioService.aggregate_outcome(market_fills, "NO");

            const yes_price = PortfolioService.current_price_cents(
                first.market.polymarket.yesTokenId,
            );
            const no_price = PortfolioService.current_price_cents(
                first.market.polymarket.noTokenId,
            );

            const yes_claimed = claimed.has(`${first.marketId}:YES`);
            const no_claimed = claimed.has(`${first.marketId}:NO`);

            if (yes_agg.shares > 0 && !yes_claimed) {
                ranked.push({
                    dto: PortfolioService.build_position(first, "YES", yes_agg, yes_price),
                    last_fill_at: PortfolioService.last_fill_at(market_fills, "YES"),
                });
            }
            if (no_agg.shares > 0 && !no_claimed) {
                ranked.push({
                    dto: PortfolioService.build_position(first, "NO", no_agg, no_price),
                    last_fill_at: PortfolioService.last_fill_at(market_fills, "NO"),
                });
            }
        }
        ranked.sort((a, b) => b.last_fill_at - a.last_fill_at);
        return ranked.map((r) => r.dto);
    }

    private static last_fill_at(fills: FillRow[], outcome: "YES" | "NO"): number {
        let latest = 0;
        for (const f of fills) {
            if (f.outcome !== outcome) continue;
            const ts = f.createdAt.getTime();
            if (ts > latest) latest = ts;
        }
        return latest;
    }

    /**
     * Returns a set of `${marketId}:${outcome}` keys for every Claim row
     * the user already has. Used by {@link list_positions} to hide
     * already-redeemed positions on page refresh — without this, the
     * Fill-based aggregation has no way to know the on-chain claim ran
     * and the position keeps showing up with `claimableUsd > 0`.
     */
    private static async fetch_claimed_keys(user_id: string): Promise<Set<string>> {
        const rows = await prisma.claim.findMany({
            where: { userId: user_id },
            select: { marketId: true, outcome: true },
        });
        return new Set(rows.map((r) => `${r.marketId}:${r.outcome}`));
    }

    public async list_fills(user_id: string): Promise<FillDTO[]> {
        const fills = await prisma.fill.findMany({
            where: { userId: user_id },
            orderBy: { createdAt: "desc" },
            take: FILL_HISTORY_LIMIT,
            include: { market: { select: { name: true } } },
        });
        return fills.map((f) => ({
            id: f.id,
            marketId: f.marketId,
            marketName: f.market.name,
            side: f.side as FillDTO["side"],
            outcome: f.outcome as FillDTO["outcome"],
            priceCents: f.price,
            size: f.size,
            txSig: f.solanaTxSig,
            createdAt: f.createdAt.toISOString(),
        }));
    }

    public async get_profit_loss(user_id: string, range: ProfitTimeRange): Promise<ProfitLossDTO> {
        const now = new Date();
        const cutoff = range === "ALL" ? null : now.getTime() - RANGE_DAYS[range] * DAY_MS;
        const where = { userId: user_id, createdAt: { lte: now } };
        const [fills, claims] = await prisma.$transaction(
            [
                prisma.fill.findMany({
                    where,
                    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
                    select: {
                        marketId: true,
                        outcome: true,
                        side: true,
                        size: true,
                        price: true,
                        createdAt: true,
                        market: {
                            select: {
                                status: true,
                                winningOutcome: true,
                                resolvedAt: true,
                                polymarket: { select: { yesTokenId: true, noTokenId: true } },
                            },
                        },
                    },
                }),
                prisma.claim.findMany({
                    where,
                    select: { marketId: true, outcome: true, payoutCents: true, createdAt: true },
                }),
            ],
            { isolationLevel: "RepeatableRead" },
        );

        // Trading cash flows plus the change in marked inventory are equivalent to
        // realized P&L plus the change in unrealized P&L, without rounding cost basis.
        let total_cents = 0;
        let realized_cents = 0;
        const holdings = new Map<string, PortfolioHolding>();
        for (const fill of fills) {
            const key = `${fill.marketId}:${fill.outcome}`;
            let holding = holdings.get(key);
            if (!holding) {
                const { yesTokenId, noTokenId } = fill.market.polymarket;
                holding = {
                    market: fill.market,
                    outcome: fill.outcome,
                    tokenId: fill.outcome === "YES" ? yesTokenId : noTokenId,
                    openingShares: 0,
                    openingCostCents: 0,
                    shares: 0,
                    costCents: 0,
                    claimedInRange: false,
                };
                holdings.set(key, holding);
            }
            const shares = fill.side === "BUY" ? fill.size : -fill.size;
            let sold_cost_cents = 0;
            if (fill.side === "BUY") {
                holding.costCents += shares * fill.price;
            } else if (holding.shares > 0) {
                sold_cost_cents =
                    holding.costCents * (Math.min(fill.size, holding.shares) / holding.shares);
                holding.costCents -= sold_cost_cents;
            }
            holding.shares += shares;
            if (cutoff !== null && fill.createdAt.getTime() < cutoff) {
                holding.openingCostCents = holding.costCents;
                holding.openingShares = holding.shares;
            } else {
                total_cents -= shares * fill.price;
                if (fill.side === "SELL")
                    realized_cents += fill.size * fill.price - sold_cost_cents;
            }
        }

        for (const claim of claims) {
            // A claim drains the winning outcome's entire remaining balance.
            const holding = holdings.get(`${claim.marketId}:${claim.outcome}`);
            if (holding) holding.shares = 0;
            if (cutoff !== null && claim.createdAt.getTime() < cutoff) {
                if (holding) holding.openingShares = 0;
            } else {
                if (holding) holding.claimedInRange = true;
                total_cents += claim.payoutCents;
                realized_cents += claim.payoutCents - (holding?.costCents ?? 0);
            }
        }

        const opening_shares = new Map<string, number>();
        const unpriced_shares = new Map<string, number>();
        for (const holding of holdings.values()) {
            const { market, outcome, tokenId, shares, openingShares } = holding;
            const status = PortfolioService.position_status(
                market.status,
                market.winningOutcome,
                outcome,
            );
            const settlement = PortfolioService.settlement_price_cents(status);
            if (shares > 0) {
                const mark = settlement ?? PortfolioService.current_price_cents(tokenId);
                if (mark === null) {
                    unpriced_shares.set(tokenId, (unpriced_shares.get(tokenId) ?? 0) + shares);
                } else {
                    total_cents += shares * mark;
                }
            }
            if (cutoff === null || openingShares <= 0) continue;
            if (holding.claimedInRange) {
                // Redemption closes this outcome. Recognize the gain against its cost basis.
                total_cents -= holding.openingCostCents;
            } else if (
                settlement !== null &&
                market.resolvedAt &&
                market.resolvedAt.getTime() < cutoff
            ) {
                total_cents -= openingShares * settlement;
            } else {
                opening_shares.set(tokenId, (opening_shares.get(tokenId) ?? 0) + openingShares);
            }
        }

        const partial: ProfitLossDTO = {
            totalCents: null,
            realizedCents: Math.round(realized_cents),
        };
        if (unpriced_shares.size > 0) {
            const current_value = await PortfolioService.marked_value_cents(
                unpriced_shares,
                async (token_id) => {
                    const book = await fetch_polymarket_fallback(token_id);
                    return PortfolioService.bid_price_cents(book?.bids[0]?.price ?? null);
                },
            );
            if (current_value === null) return partial;
            total_cents += current_value;
        }

        if (cutoff !== null && opening_shares.size > 0) {
            const opening_value = await PortfolioService.marked_value_cents(
                opening_shares,
                (token_id) => PortfolioService.opening_price_cents(token_id, cutoff),
            );
            if (opening_value === null) return partial;
            total_cents -= opening_value;
        }
        return { totalCents: Math.round(total_cents) };
    }

    private static async marked_value_cents(
        shares_by_token: Map<string, number>,
        price_cents: (_token_id: string) => Promise<number | null>,
    ): Promise<number | null> {
        const holdings = [...shares_by_token];
        let total = 0;
        for (let i = 0; i < holdings.length; i += PRICE_LOOKUP_CONCURRENCY) {
            const marks = await Promise.all(
                holdings.slice(i, i + PRICE_LOOKUP_CONCURRENCY).map(async ([token_id, shares]) => {
                    const mark = await price_cents(token_id);
                    return mark === null ? null : shares * mark;
                }),
            );
            for (const mark of marks) {
                if (mark === null) return null;
                total += mark;
            }
        }
        return total;
    }

    private static async opening_price_cents(
        token_id: string,
        cutoff: number,
    ): Promise<number | null> {
        const end = Math.floor(cutoff / 1_000);
        const start = end - OPENING_PRICE_LOOKBACK_SECONDS;
        let history: PriceHistoryPoint[];
        try {
            history = await services.clob.fetch_price_history(token_id, {
                startTs: start,
                endTs: end + 1,
                fidelity: 5,
            });
        } catch (err) {
            console.warn("[portfolio/opening-price] price history unavailable", token_id, err);
            return null;
        }
        let latest: PriceHistoryPoint | undefined;
        for (const point of history) {
            if (
                point.t >= start &&
                point.t <= end &&
                point.p >= 0 &&
                point.p <= 1 &&
                (!latest || point.t > latest.t)
            ) {
                latest = point;
            }
        }
        return PortfolioService.bid_price_cents(latest?.p ?? null);
    }

    private static async fetch_user_fills(user_id: string): Promise<FillRow[]> {
        return prisma.fill.findMany({
            where: { userId: user_id },
            orderBy: { createdAt: "asc" },
            include: {
                market: {
                    include: {
                        polymarket: {
                            select: { yesTokenId: true, noTokenId: true, imageUrl: true },
                        },
                    },
                },
            },
        }) as unknown as Promise<FillRow[]>;
    }

    private static group_by_market(fills: FillRow[]): Map<string, FillRow[]> {
        const map = new Map<string, FillRow[]>();
        for (const f of fills) {
            const list = map.get(f.marketId) ?? [];
            list.push(f);
            map.set(f.marketId, list);
        }
        return map;
    }

    private static aggregate_outcome(fills: FillRow[], outcome: "YES" | "NO"): OutcomeAggregate {
        let shares = 0;
        let avg = 0;
        for (const f of fills) {
            if (f.outcome !== outcome) continue;
            if (f.side === "BUY") {
                const total = shares + f.size;
                avg = total === 0 ? 0 : (avg * shares + f.price * f.size) / total;
                shares = total;
            } else {
                shares = Math.max(0, shares - f.size);
                if (shares === 0) avg = 0;
            }
        }
        return { shares, avgCostCents: Math.round(avg) };
    }

    private static current_price_cents(token_id: string): number | null {
        const top = services.book_cache.getTopOfBook(token_id);
        return PortfolioService.bid_price_cents(top?.bestBid ?? null);
    }

    private static bid_price_cents(price: number | null): number | null {
        if (price === null || !Number.isFinite(price) || price < 0 || price > 1) return null;
        const cents = Math.round(price * 100 - Math.max(0, ENV.SERVER_QUOTE_SPREAD_CENTS));
        // Match the executable sell-price bounds.
        return Math.max(1, Math.min(99, cents));
    }

    private static settlement_price_cents(status: PositionStatus): number | null {
        if (status === "WON") return 100;
        if (status === "LOST") return 0;
        return null;
    }

    private static build_position(
        sample: FillRow,
        outcome: "YES" | "NO",
        agg: OutcomeAggregate,
        current_cents: number | null,
    ): PositionDTO {
        const m = sample.market;
        const status = PortfolioService.position_status(m.status, m.winningOutcome, outcome);
        const traded_usd = (agg.avgCostCents * agg.shares) / 100;
        const to_win_usd = agg.shares;
        const claimable_usd = status === "WON" ? agg.shares : 0;
        const mark = PortfolioService.settlement_price_cents(status) ?? current_cents;
        const value_usd = mark === null ? traded_usd : (mark * agg.shares) / 100;

        return {
            marketId: m.id,
            marketName: m.name,
            marketImage: m.polymarket.imageUrl,
            marketStatus: m.status as MarketStatus,
            winningOutcome: m.winningOutcome as Outcome | null,
            endAt: m.endAt.toISOString(),
            outcome: outcome as Outcome,
            shares: agg.shares,
            avgCostCents: agg.avgCostCents,
            currentPriceCents: current_cents,
            tradedUsd: +traded_usd.toFixed(2),
            toWinUsd: +to_win_usd.toFixed(2),
            valueUsd: +value_usd.toFixed(2),
            status,
            claimableUsd: +claimable_usd.toFixed(2),
        };
    }

    private static position_status(
        market_status: FillRow["market"]["status"],
        winning: "YES" | "NO" | null,
        outcome: "YES" | "NO",
    ): PositionStatus {
        if (market_status !== "RESOLVED") return "OPEN";
        if (winning === null) return "OPEN";
        return winning === outcome ? "WON" : "LOST";
    }
}
