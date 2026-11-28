'use client';
import { JSX, useCallback, useSyncExternalStore } from 'react';
import { motion } from 'motion/react';
import type { MarketDetailDTO, MarketDTO } from '@solmarket/types';
import { usePortfolioSync } from '@/hooks/usePortfolioSync';
import ResolvedPanel from './ResolvedPanel';
import AwaitingResolutionPanel from './AwaitingResolutionPanel';
import TradeForm from './TradeForm';

interface Props {
    market: MarketDTO;
    tradingPause?: MarketDetailDTO['tradingPause'];
}

// Browsers store timeout delays as signed 32-bit integers.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const get_server_snapshot = () => false;

function useMarketEnded(end_at: string, enabled: boolean): boolean {
    const deadline = Date.parse(end_at);
    const get_snapshot = useCallback(() => enabled && deadline <= Date.now(), [deadline, enabled]);
    const subscribe = useCallback(
        (on_change: () => void) => {
            if (!enabled || !Number.isFinite(deadline)) return () => {};

            let timer: ReturnType<typeof setTimeout> | undefined;
            function schedule() {
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    on_change();
                } else {
                    timer = setTimeout(schedule, Math.min(remaining, MAX_TIMEOUT_MS));
                }
            }
            schedule();
            return () => clearTimeout(timer);
        },
        [deadline, enabled],
    );

    return useSyncExternalStore(subscribe, get_snapshot, get_server_snapshot);
}

function TradingUnavailable({ title, reason }: { title: string; reason: string }): JSX.Element {
    return (
        <div role="status" className="px-5 py-6">
            <div className="text-[10px] tracking-[0.2em] uppercase text-amber-300/80">{title}</div>
            <p className="text-[13px] text-white/85 mt-1">{reason}</p>
        </div>
    );
}

function pause_reason(reason: string | null | undefined): string {
    switch (reason) {
        case 'UMA_DISPUTE':
            return 'Trading is paused while a Polymarket UMA dispute is being resolved.';
        case 'HEDGE_FAILURE':
            return 'Trading is paused because we could not complete a market hedge.';
        default:
            return 'Buying and selling are temporarily paused for this market.';
    }
}

export default function EventTradePanel({ market, tradingPause }: Props): JSX.Element {
    usePortfolioSync();

    const is_resolved = market.status === 'RESOLVED';
    const is_paused = market.status === 'PAUSED' || Boolean(tradingPause);
    const has_ended = useMarketEnded(market.endAt, !is_resolved);

    return (
        <motion.aside
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.45, ease: [0.25, 0.46, 0.45, 0.94] }}
            className="rounded-lg bg-dark-base p-1"
        >
            {is_resolved ? (
                <ResolvedPanel market={market} />
            ) : is_paused ? (
                <TradingUnavailable
                    title="Market paused"
                    reason={pause_reason(tradingPause?.reason)}
                />
            ) : has_ended && market.kind === 'FAST_MOVING' ? (
                <AwaitingResolutionPanel />
            ) : has_ended ? (
                <TradingUnavailable
                    title="Market ended"
                    reason="Buying and selling closed when the market reached its end time."
                />
            ) : (
                <TradeForm market={market} />
            )}
        </motion.aside>
    );
}
