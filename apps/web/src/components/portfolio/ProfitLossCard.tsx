'use client';
import { JSX, useState } from 'react';
import type { ProfitLossDTO } from '@solmarket/types';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { usePortfolioProfitLoss } from '@/hooks/usePortfolioProfitLoss';
import { PROFIT_TIME_RANGES, type ProfitTimeRange } from './types';

const PERIOD_LABELS: Record<ProfitTimeRange, string> = {
    '1D': 'Past Day',
    '1W': 'Past Week',
    '1M': 'Past Month',
    ALL: 'All Time',
};

const STATUS_LABELS = {
    'signed-out': 'Sign in to view profit or loss',
    loading: 'Loading…',
    error: 'Unable to load profit or loss',
};

const usd_fmt = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    signDisplay: 'exceptZero',
});

export default function ProfitLossCard(): JSX.Element {
    const [activeRange, setActiveRange] = useState<ProfitTimeRange>('1D');
    const summary = usePortfolioProfitLoss(activeRange);

    return (
        <div className="border border-white/8 col-span-1 p-5 sm:p-6 bg-dark-base rounded-lg flex flex-col">
            <div className="w-full flex flex-col gap-y-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-x-2 text-[11px] uppercase tracking-[0.18em] font-medium text-white/55">
                    <span className="size-1.5 rounded-full bg-white/40" />
                    Profit / Loss
                </div>
                <div className="flex items-center gap-x-0.5 bg-white/[0.04] p-0.5 self-start sm:self-auto rounded-md">
                    {PROFIT_TIME_RANGES.map((range) => {
                        const isActive = range === activeRange;
                        return (
                            <Button
                                key={range}
                                variant="ghost"
                                aria-pressed={isActive}
                                onClick={() => setActiveRange(range)}
                                className={cn(
                                    'h-7 rounded-[5px] px-2.5 text-[11px] font-medium tabular-nums',
                                    isActive
                                        ? 'bg-alpha/15 text-alpha hover:bg-alpha/15 hover:text-alpha'
                                        : 'text-white/45 hover:bg-transparent hover:text-white/80',
                                )}
                            >
                                {range}
                            </Button>
                        );
                    })}
                </div>
            </div>
            <div className="mt-5 min-h-9 sm:min-h-10" aria-live="polite">
                {summary.status === 'success' ? (
                    <ProfitLossAmount data={summary.data} />
                ) : (
                    <span className="text-sm text-white/55">{STATUS_LABELS[summary.status]}</span>
                )}
            </div>
            <p className="mt-1.5 text-xs text-white/45">{PERIOD_LABELS[activeRange]}</p>
            <div className="mt-auto pt-6">
                <div className="h-px w-full bg-gradient-to-r from-transparent via-white/10 to-transparent" />
                <p className="mt-3 text-center text-[10px] uppercase tracking-[0.18em] text-white/30">
                    Performance chart available soon
                </p>
            </div>
        </div>
    );
}

function ProfitLossAmount({ data }: { data: ProfitLossDTO }): JSX.Element {
    const amount = data.totalCents === null ? data.realizedCents : data.totalCents;
    return (
        <>
            <span
                className={cn(
                    'text-3xl sm:text-[40px] leading-none font-semibold tracking-tight tabular-nums',
                    amount > 0 && 'text-emerald-400',
                    amount < 0 && 'text-rose-400',
                    amount === 0 && 'text-white',
                )}
            >
                {usd_fmt.format(amount / 100)}
            </span>
            {data.totalCents === null && (
                <p className="mt-1.5 text-xs text-white/55">Realized P&amp;L · Price unavailable</p>
            )}
        </>
    );
}
