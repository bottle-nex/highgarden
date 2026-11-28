import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { Market, Listing, MarketDetailDTO, PolyMarket } from '@solmarket/types';
import { MarketStatus, Outcome } from '@solmarket/types';

// Shape we actually display: Market + its relations flattened
export interface MarketEntry {
    id: string;
    name: string;
    description: string;
    solanaMarketPda: string | null;
    polyMarketId: string;
    status: MarketStatus;
    tradingPause: MarketDetailDTO['tradingPause'];
    winningOutcome: Outcome | null;
    endAt: Date;
    resolvedAt: Date | null;
    /** Server tells us when the on-chain `resolve_market` instruction
     *  has landed. Independent of status=RESOLVED: outcome is visible
     *  the moment gamma publishes (status flips) but the Claim button
     *  only enables once this goes true. */
    claimable: boolean;
    // From PolyMarket relation
    yesTokenId: string;
    noTokenId: string;
    tickSize: string;
    negRisk: boolean;
    tags: string[];
    // From Listing relation
    volume24hUsd: number | null;
    liquidityUsd: number | null;
}

function toMarketEntry(
    m: Market & { polymarket?: PolyMarket; listing?: Listing | null },
): MarketEntry {
    return {
        id: m.id,
        name: m.name,
        description: m.description,
        solanaMarketPda: m.solanaMarketPda,
        polyMarketId: m.polyMarketId,
        status: m.status,
        tradingPause: null,
        winningOutcome: m.winningOutcome,
        endAt: m.endAt,
        resolvedAt: m.resolvedAt,
        // Server-side hydration path doesn't fetch ResolverState — used
        // by tests / scripts where on-chain status isn't material.
        // The DTO path (dto_to_market_entry) carries the real value.
        claimable: false,
        yesTokenId: m.polymarket?.yesTokenId ?? '',
        noTokenId: m.polymarket?.noTokenId ?? '',
        tickSize: m.polymarket?.tickSize ?? '0.01',
        negRisk: m.polymarket?.negRisk ?? false,
        tags: m.polymarket?.tags ?? [],
        volume24hUsd: m.listing?.volume24hUsd ?? null,
        liquidityUsd: m.listing?.liquidityUsd ?? null,
    };
}

function dto_to_market_entry(m: MarketDetailDTO): MarketEntry {
    return {
        id: m.id,
        name: m.name,
        description: m.description,
        solanaMarketPda: m.solanaMarketPda,
        polyMarketId: m.polyMarketId,
        status: m.status,
        tradingPause: m.tradingPause ?? null,
        winningOutcome: m.winningOutcome,
        endAt: new Date(m.endAt),
        resolvedAt: m.resolvedAt ? new Date(m.resolvedAt) : null,
        claimable: m.claimable,
        yesTokenId: m.yesTokenId,
        noTokenId: m.noTokenId,
        tickSize: m.tickSize,
        negRisk: m.negRisk,
        tags: m.tags ?? [],
        volume24hUsd: m.volume24hUsd,
        liquidityUsd: m.liquidityUsd,
    };
}

interface MarketsState {
    byId: Record<string, MarketEntry>;
    /** Stable ordered list of ids as returned from the server */
    ids: string[];
    fetchStatus: 'idle' | 'loading' | 'ready' | 'error';
    error: string | null;

    // Actions
    hydrate: (markets: (Market & { polymarket?: PolyMarket; listing?: Listing | null })[]) => void;
    upsert_one: (market: MarketDetailDTO) => void;
    setFetchStatus: (s: MarketsState['fetchStatus'], error?: string) => void;
    /** Called when a MARKET_STATUS_CHANGE WS event arrives */
    applyStatusChange: (marketId: string, status: MarketStatus) => void;
    /** Called when a MARKET_RESOLVED WS event arrives. Fires twice per
     *  market: once with claimable=false right after gamma publishes
     *  (so the outcome is visible immediately), once with claimable=true
     *  after the on-chain `resolve_market` confirms (so the Claim
     *  button enables). */
    applyResolution: (
        marketId: string,

        winningOutcome: Outcome,

        resolvedAt: Date,

        claimable: boolean,
    ) => void;
}

export const useMarketsStore = create<MarketsState>()(
    devtools(
        (set) => ({
            byId: {},
            ids: [],
            fetchStatus: 'idle',
            error: null,

            hydrate: (markets) =>
                set(
                    (s) => {
                        const byId = { ...s.byId };
                        const seen = new Set(s.ids);
                        const ids = [...s.ids];
                        for (const m of markets) {
                            byId[m.id] = toMarketEntry(m);
                            if (!seen.has(m.id)) {
                                ids.push(m.id);
                                seen.add(m.id);
                            }
                        }
                        return { byId, ids, fetchStatus: 'ready', error: null };
                    },
                    false,
                    'markets/hydrate',
                ),

            upsert_one: (market) =>
                set(
                    (s) => {
                        const entry = dto_to_market_entry(market);
                        const prev = s.byId[entry.id];
                        // A detail request can return an older snapshot than MARKET_RESOLVED.
                        // A resolved market with a known winner is terminal.
                        if (
                            prev?.status === MarketStatus.RESOLVED &&
                            prev.winningOutcome !== null
                        ) {
                            entry.status = prev.status;
                            entry.winningOutcome ??= prev.winningOutcome;
                            entry.resolvedAt ??= prev.resolvedAt;
                            entry.claimable ||= prev.claimable;
                        }
                        const byId = { ...s.byId, [entry.id]: entry };
                        const ids = s.ids.includes(entry.id) ? s.ids : [...s.ids, entry.id];
                        return { byId, ids };
                    },
                    false,
                    'markets/upsert_one',
                ),

            setFetchStatus: (fetchStatus, error) =>
                set({ fetchStatus, error: error ?? null }, false, 'markets/setFetchStatus'),

            applyStatusChange: (marketId, status) =>
                set(
                    (s) => {
                        const prev = s.byId[marketId];
                        if (!prev || prev.status === status) return s;
                        return { byId: { ...s.byId, [marketId]: { ...prev, status } } };
                    },
                    false,
                    'markets/applyStatusChange',
                ),

            applyResolution: (marketId, winningOutcome, resolvedAt, claimable) =>
                set(
                    (s) => {
                        const prev = s.byId[marketId];
                        if (!prev) return s;
                        // Never regress claimable=true back to false —
                        // protects against the rare case where the
                        // outcome-pending broadcast arrives AFTER the
                        // claimable=true follow-up (e.g. reordered
                        // redis delivery).
                        const next_claimable = prev.claimable || claimable;
                        return {
                            byId: {
                                ...s.byId,
                                [marketId]: {
                                    ...prev,
                                    status: MarketStatus.RESOLVED,
                                    winningOutcome,
                                    resolvedAt,
                                    claimable: next_claimable,
                                },
                            },
                        };
                    },
                    false,
                    'markets/applyResolution',
                ),
        }),
        { name: 'MarketsStore' },
    ),
);

// ─── Selectors ───────────────────────────────────────────────────────────────

export const selectMarketById = (id: string) => (s: MarketsState) => s.byId[id];
export const selectAllMarkets = (s: MarketsState) => s.ids.map((id) => s.byId[id]).filter(Boolean);
export const selectOpenMarkets = (s: MarketsState) =>
    s.ids.map((id) => s.byId[id]).filter((m) => m?.status === MarketStatus.OPEN);
export const selectMarketsReady = (s: MarketsState) => s.fetchStatus === 'ready';
