'use client';
import { JSX } from 'react';
import type { LimitOrderDTO } from '@solmarket/types';
import { cn } from '@/lib/utils';
import { localize_market_title } from '@/utils/localize-et';

/** Shared look for one limit order line, used by the open and history lists. */
export function OrderRow({
    order,
    action,
}: {
    order: LimitOrderDTO;
    action?: JSX.Element | null;
}): JSX.Element {
    const is_yes = order.outcome === 'YES';
    const is_buy = order.side === 'BUY';
    const side_text = `${is_buy ? 'Buy' : 'Sell'} ${is_yes ? 'Yes' : 'No'}`;
    return (
        <div className="flex flex-col gap-y-2 md:grid md:grid-cols-[3fr_1fr_1fr_1fr_auto] md:gap-x-4 md:items-center px-3 py-4 border-b border-white/[0.06]">
            <div className="min-w-0">
                <p className="text-sm text-white/95 truncate font-medium">
                    {localize_market_title(order.marketName)}
                </p>
                <div className="flex items-center gap-x-2 mt-1.5 flex-wrap">
                    <span
                        className={cn(
                            'inline-flex items-center text-[11px] px-2.5 py-0.5 rounded-full font-semibold tracking-wide',
                            is_yes ? 'bg-emerald-600/90 text-white' : 'bg-rose-500/90 text-white',
                        )}
                    >
                        {side_text} at {order.limitPriceCents}¢
                    </span>
                    <span className="text-xs text-white/50 tabular-nums">
                        {order.filledSize} of {order.size} shares
                    </span>
                </div>
                <p className="mt-1.5 text-xs text-white/55 leading-relaxed">{order.message}</p>
            </div>
            <div className="text-sm text-white/75 tabular-nums md:text-right">
                <span className="md:hidden text-[10px] uppercase tracking-wider text-white/40 mr-2">
                    Held
                </span>
                {order.side === 'BUY'
                    ? `$${order.heldUsd.toFixed(2)}`
                    : `${order.heldShares} shares`}
            </div>
            <div className="text-sm text-white/75 tabular-nums md:text-right">
                <span className="md:hidden text-[10px] uppercase tracking-wider text-white/40 mr-2">
                    Avg fill
                </span>
                {order.avgFillPriceCents !== null ? `${order.avgFillPriceCents}¢` : '-'}
            </div>
            <div className="text-xs text-white/50 md:text-right">
                {order.closedAt
                    ? new Date(order.closedAt).toLocaleString(undefined, {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                      })
                    : order.expiresAt
                      ? `Ends ${new Date(order.expiresAt).toLocaleString(undefined, {
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                        })}`
                      : 'Until market ends'}
            </div>
            {action ? <div className="flex justify-end">{action}</div> : <div />}
        </div>
    );
}
