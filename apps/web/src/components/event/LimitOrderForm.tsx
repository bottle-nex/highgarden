'use client';
import { JSX, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { MarketDTO } from '@solmarket/types';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useRequireAuth } from '@/hooks/useRequireAuth';
import { refresh_positions } from '@/hooks/useOrdersSync';
import orders_api, { OrderError } from '@/lib/api/orders';
import { useWalletBalance } from '@/hooks/useWalletBalance';
import { useOrdersStore } from '@/store/orders/useOrdersStore';
import { usePositionsStore } from '@/store/portfolio/usePositionsStore';
import { cn } from '@/lib/utils';

interface Props {
    market: MarketDTO;
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

/**
 * Place a limit order: pick the price, the shares and when it ends. The order
 * waits on the server and fills by itself when the market reaches your price.
 */
export default function LimitOrderForm({ market }: Props): JSX.Element {
    const requireAuth = useRequireAuth();
    const upsert = useOrdersStore((s) => s.upsert);
    const wallet = useWalletBalance({ enabled: true });
    const [side, set_side] = useState<'BUY' | 'SELL'>('BUY');
    const [outcome, set_outcome] = useState<'YES' | 'NO'>('YES');
    const [price, set_price] = useState('');
    const [shares, set_shares] = useState('');
    const [ends_at, set_ends_at] = useState('');
    const [submitting, set_submitting] = useState(false);
    // Same id on a retry, so a double click or a lost reply cannot place two orders.
    const request_id = useRef<string>(crypto.randomUUID());

    const owned = usePositionsStore((s) =>
        s.positions.find((p) => p.marketId === market.id && p.outcome === outcome),
    );
    const sellable = Math.max(0, (owned?.shares ?? 0) - (owned?.heldShares ?? 0));

    const price_n = Number(price);
    const shares_n = Number(shares);
    const price_ok = Number.isInteger(price_n) && price_n >= 1 && price_n <= 99;
    const shares_ok = Number.isInteger(shares_n) && shares_n >= 1;
    const total_cents = price_ok && shares_ok ? price_n * shares_n : 0;
    const min_ok = total_cents >= 100;
    const available_usd = wallet.data?.availableUsd ?? 0;
    const funds_short = side === 'BUY' && total_cents / 100 > available_usd;
    const shares_short = side === 'SELL' && shares_n > sellable;

    let problem: string | null = null;
    if (!market.solanaMarketPda) problem = 'Trading is not yet available on this market';
    else if (price !== '' && !price_ok) problem = 'Price must be a whole number from 1¢ to 99¢';
    else if (shares !== '' && !shares_ok) problem = 'Shares must be a whole number, at least 1';
    else if (price_ok && shares_ok && !min_ok) problem = 'The order must be worth at least $1';
    else if (funds_short)
        problem = `You have ${usd.format(available_usd)} available, this needs ${usd.format(total_cents / 100)}`;
    else if (shares_short) problem = `You can sell up to ${sellable} ${outcome} shares`;

    const can_submit = !problem && price_ok && shares_ok && min_ok && !submitting;

    const submit = async () => {
        if (!requireAuth()) return;
        if (!can_submit) return;
        set_submitting(true);
        try {
            const order = await orders_api.place({
                marketId: market.id,
                side,
                outcome,
                priceCents: price_n,
                size: shares_n,
                expiresAt: ends_at ? new Date(ends_at).toISOString() : undefined,
                requestId: request_id.current,
            });
            upsert(order);
            refresh_positions();
            request_id.current = crypto.randomUUID();
            toast.success(
                `Limit order placed: ${side === 'BUY' ? 'buy' : 'sell'} ${shares_n} ${outcome} at ${price_n}¢`,
                {
                    description: order.message,
                },
            );
            set_shares('');
        } catch (err) {
            toast.error(
                err instanceof OrderError ? err.message : 'Could not place the order. Try again.',
            );
        } finally {
            set_submitting(false);
        }
    };

    return (
        <TooltipProvider delay={150}>
            <div className="px-3 sm:px-5 pt-3 sm:pt-4 pb-4 sm:pb-5 space-y-3">
                <div className="flex gap-2">
                    {(['BUY', 'SELL'] as const).map((s) => (
                        <Button
                            key={s}
                            variant={side === s ? 'default' : 'outline'}
                            onClick={() => set_side(s)}
                            className="flex-1 rounded-md"
                        >
                            {s === 'BUY' ? 'Buy' : 'Sell'}
                        </Button>
                    ))}
                </div>
                <div className="grid grid-cols-2 gap-2">
                    {(['YES', 'NO'] as const).map((o) => (
                        <Button
                            key={o}
                            variant={outcome === o ? 'default' : 'outline'}
                            onClick={() => set_outcome(o)}
                            className="rounded-md"
                        >
                            {o === 'YES' ? 'Yes' : 'No'}
                        </Button>
                    ))}
                </div>

                <label className="block space-y-1">
                    <span className="text-[12px] text-white/55">
                        <Tooltip>
                            <TooltipTrigger
                                render={(props) => (
                                    <span
                                        {...props}
                                        className="underline decoration-dotted underline-offset-4 cursor-help"
                                    >
                                        Limit price
                                    </span>
                                )}
                            />
                            <TooltipContent>
                                {side === 'BUY'
                                    ? 'The most you will pay per share, fees included.'
                                    : 'The least you will get per share, fees included.'}
                            </TooltipContent>
                        </Tooltip>{' '}
                        (¢)
                    </span>
                    <input
                        inputMode="numeric"
                        placeholder="e.g. 55"
                        value={price}
                        onChange={(e) => set_price(e.target.value.replace(/[^0-9]/g, ''))}
                        className="h-10 w-full rounded-md bg-white/[0.03] border border-white/10 px-3 text-sm text-white tabular-nums outline-none focus-visible:border-white/30"
                    />
                </label>

                <label className="block space-y-1">
                    <span className="text-[12px] text-white/55">Shares</span>
                    <input
                        inputMode="numeric"
                        placeholder="0"
                        value={shares}
                        onChange={(e) => set_shares(e.target.value.replace(/[^0-9]/g, ''))}
                        className="h-10 w-full rounded-md bg-white/[0.03] border border-white/10 px-3 text-sm text-white tabular-nums outline-none focus-visible:border-white/30"
                    />
                </label>

                <label className="block space-y-1">
                    <span className="text-[12px] text-white/55">
                        Ends (optional, default: market end)
                    </span>
                    <input
                        type="datetime-local"
                        value={ends_at}
                        onChange={(e) => set_ends_at(e.target.value)}
                        className="h-10 w-full rounded-md bg-white/[0.03] border border-white/10 px-3 text-sm text-white outline-none"
                    />
                </label>

                <div className="flex items-center justify-between text-[12px] text-white/55">
                    <span>{side === 'BUY' ? 'Max you pay' : 'Min you get'}</span>
                    <span className="tabular-nums text-white/85">
                        {usd.format(total_cents / 100)}
                    </span>
                </div>
                {side === 'SELL' && (
                    <p className="text-[11px] text-white/45">
                        You can sell up to {sellable} {outcome} shares.
                    </p>
                )}
                {side === 'BUY' && (
                    <p className="text-[11px] text-white/45">
                        Available {usd.format(available_usd)}. The money is held until the order
                        closes.
                    </p>
                )}

                {problem && <p className="text-[11px] text-white/45 text-center">{problem}</p>}

                <Button
                    onClick={submit}
                    disabled={!can_submit}
                    className={cn('w-full h-11 rounded-md font-semibold')}
                >
                    {submitting ? 'Placing…' : `Place limit ${side === 'BUY' ? 'buy' : 'sell'}`}
                </Button>
            </div>
        </TooltipProvider>
    );
}
