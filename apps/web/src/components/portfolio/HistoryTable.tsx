'use client';
import { JSX, ReactNode, useMemo } from 'react';
import { LuExternalLink } from 'react-icons/lu';
import type { FillDTO, WithdrawalDTO, WithdrawalStatus } from '@solmarket/types';
import { Outcome, Side } from '@solmarket/types';
import { Button } from '@/components/ui/button';
import { solana_explorer_transaction } from '@/lib/solana/network';
import { cn } from '@/lib/utils';
import { selectAllFills, selectFillsLoading, useFillsStore } from '@/store/portfolio/useFillsStore';
import { useWithdrawalsStore } from '@/store/portfolio/useWithdrawalsStore';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';
import {
    format_withdrawal_amount,
    portfolio_history,
    shorten_withdrawal_address,
    withdrawal_failure_message,
} from '@/utils/withdrawals';
import EmptyTabState from './EmptyTabState';
import { localize_market_title } from '@/utils/localize-et';

const COLUMN_HEADERS = ['Market / destination', 'Action', 'Price', 'Shares', 'Total', 'When'];

const ROW_CLASSES =
    'flex flex-col gap-y-3 md:grid md:grid-cols-[3fr_1fr_1fr_1fr_1fr_1fr_56px] md:gap-x-4 md:items-center px-2 py-4 md:py-3 border-t border-white/[0.06] hover:bg-white/[0.015] transition-colors';

const STATUS_LABELS: Record<WithdrawalStatus, string> = {
    PROCESSING: 'Processing',
    COMPLETED: 'Completed',
    FAILED: 'Failed',
};

const SOLSCAN_BASE = 'https://solscan.io/tx/';

export default function HistoryTable({ search }: { search: string }): JSX.Element {
    const fills = useFillsStore(selectAllFills);
    const fills_loading = useFillsStore(selectFillsLoading);
    const fills_error = useFillsStore((s) => s.error);
    const { rows, loading, loaded, error, refresh } = useWithdrawalsStore();
    const signed_in = useUserSessionStore((s) => Boolean(s.session?.user?.token));
    const visible = useMemo(() => portfolio_history(fills, rows, search), [fills, rows, search]);

    const waiting = (signed_in && !loaded && !error) || fills_loading;
    const has_error = error || fills_error;
    if (waiting && visible.length === 0 && !has_error) {
        return (
            <div className="mt-6 py-16 text-center text-white/40 text-sm border border-white/8 bg-dark-base rounded-lg">
                Loading history…
            </div>
        );
    }

    if (!visible.length && !has_error && !waiting) {
        return <EmptyTabState label="History" />;
    }

    return (
        <div className="mt-5">
            {error && (
                <div
                    className="mb-3 flex items-center justify-between gap-3 px-2 text-sm text-white/60"
                    role="status"
                >
                    <p>Couldn’t load withdrawals.</p>
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={loading || !signed_in}
                        onClick={() => void refresh()}
                    >
                        Retry
                    </Button>
                </div>
            )}
            {fills_error && (
                <p className="mb-3 px-2 text-sm text-white/60" role="status">
                    Couldn’t load trades.
                </p>
            )}
            {visible.length > 0 && (
                <>
                    <div className="hidden md:grid grid-cols-[3fr_1fr_1fr_1fr_1fr_1fr_56px] gap-x-4 px-2 pb-3 text-[10px] font-medium text-white/40 uppercase tracking-[0.14em] border-b border-white/8">
                        {COLUMN_HEADERS.map((header, idx) => (
                            <div
                                key={header}
                                className={
                                    idx === 0
                                        ? 'flex items-center'
                                        : 'flex items-center justify-end'
                                }
                            >
                                {header}
                            </div>
                        ))}
                        <div />
                    </div>
                    {visible.map(({ kind, entry }) =>
                        kind === 'fill' ? (
                            <HistoryRow key={`fill:${entry.id}`} fill={entry} />
                        ) : (
                            <WithdrawalRow key={`withdrawal:${entry.id}`} row={entry} />
                        ),
                    )}
                </>
            )}
        </div>
    );
}

function WithdrawalRow({ row }: { row: WithdrawalDTO }): JSX.Element {
    const amount = format_withdrawal_amount(row.amount);
    const failed = row.status === 'FAILED';
    const status = STATUS_LABELS[row.status];
    const when = (
        <time dateTime={row.createdAt} title={new Date(row.createdAt).toLocaleString()}>
            {format_when(row.createdAt)}
        </time>
    );
    const explorer =
        row.status === 'COMPLETED' && row.txSignature && row.genesisHash
            ? solana_explorer_transaction(row.txSignature, row.genesisHash)
            : null;

    return (
        <div className={ROW_CLASSES}>
            <div className="min-w-0">
                <p className="text-sm text-white font-medium md:font-normal">Withdrawal</p>
                <p className="text-xs text-white/60 truncate font-mono" title={row.destination}>
                    {shorten_withdrawal_address(row.destination)}
                </p>
                {failed && (
                    <p className="mt-1 text-xs text-white/60">
                        {withdrawal_failure_message(row.failureCode)}
                    </p>
                )}
            </div>
            <div className="grid grid-cols-2 gap-y-3 gap-x-4 md:contents">
                <HistoryStat label="Status">
                    <span className={failed ? 'text-destructive' : undefined}>{status}</span>
                </HistoryStat>
                <p
                    className={cn(
                        'hidden md:block text-right text-sm',
                        failed ? 'text-destructive' : 'text-white/75',
                    )}
                >
                    {status}
                </p>
                <div className="hidden md:block" />
                <div className="hidden md:block" />
                <HistoryStat label="Amount">{amount}</HistoryStat>
                <p className="hidden md:block text-right text-sm text-white tabular-nums">
                    {amount}
                </p>
                <HistoryStat label="When">{when}</HistoryStat>
                <p className="hidden md:block text-right text-sm text-white/50">{when}</p>
                {explorer && (
                    <a
                        href={explorer}
                        target="_blank"
                        rel="noreferrer"
                        title="View withdrawal on Solana Explorer"
                        aria-label="View withdrawal on Solana Explorer"
                        className="self-end justify-self-end text-white/50 hover:text-white transition-colors"
                    >
                        <LuExternalLink size={14} />
                    </a>
                )}
            </div>
        </div>
    );
}

function HistoryStat({ label, children }: { label: string; children: ReactNode }): JSX.Element {
    return (
        <div className="md:hidden flex flex-col gap-y-0.5">
            <span className="text-[10px] uppercase tracking-wider text-white/40">{label}</span>
            <div className="text-sm text-white/85 tabular-nums">{children}</div>
        </div>
    );
}

function HistoryRow({ fill }: { fill: FillDTO }): JSX.Element {
    const isBuy = fill.side === Side.BUY;
    const isYes = fill.outcome === Outcome.YES;
    const total_usd = (fill.priceCents * fill.size) / 100;

    return (
        <div className={ROW_CLASSES}>
            <div className="flex items-start justify-between gap-x-3 md:block min-w-0">
                <p className="text-sm text-white truncate font-medium md:font-normal flex-1">
                    {localize_market_title(fill.marketName)}
                </p>
                <a
                    href={`${SOLSCAN_BASE}${fill.txSig}`}
                    target="_blank"
                    rel="noreferrer"
                    className="md:hidden text-white/40 hover:text-white p-1 shrink-0"
                    aria-label="View transaction"
                >
                    <LuExternalLink className="size-4" />
                </a>
            </div>
            <div className="grid grid-cols-2 gap-y-3 gap-x-4 md:contents">
                <div className="md:hidden flex flex-col gap-y-0.5">
                    <span className="text-[10px] uppercase tracking-wider text-white/40">
                        Action
                    </span>
                    <div className="flex items-center gap-x-2">
                        <span
                            className={cn(
                                'inline-flex items-center text-[10px] px-2 py-0.5 rounded-full font-semibold tracking-wider',
                                isBuy
                                    ? 'bg-emerald-600/90 text-white'
                                    : 'bg-rose-500/90 text-white',
                            )}
                        >
                            {isBuy ? 'BUY' : 'SELL'}
                        </span>
                        <span
                            className={cn(
                                'inline-flex items-center text-[10px] px-2 py-0.5 rounded-full font-semibold tracking-wider',
                                isYes ? 'bg-alpha text-white' : 'bg-rose-500/90 text-white',
                            )}
                        >
                            {isYes ? 'YES' : 'NO'}
                        </span>
                    </div>
                </div>
                <div className="hidden md:flex items-center justify-end gap-x-2">
                    <span
                        className={cn(
                            'inline-flex items-center text-[10px] px-2 py-0.5 rounded-full font-semibold tracking-wider',
                            isBuy ? 'bg-emerald-600/90 text-white' : 'bg-rose-500/90 text-white',
                        )}
                    >
                        {isBuy ? 'BUY' : 'SELL'}
                    </span>
                    <span
                        className={cn(
                            'inline-flex items-center text-[10px] px-2 py-0.5 rounded-full font-semibold tracking-wider',
                            isYes ? 'bg-alpha text-white' : 'bg-rose-500/90 text-white',
                        )}
                    >
                        {isYes ? 'YES' : 'NO'}
                    </span>
                </div>
                <HistoryStat label="Price">{fill.priceCents}¢</HistoryStat>
                <div className="hidden md:block text-sm text-white/75 tabular-nums text-right">
                    {fill.priceCents}¢
                </div>
                <HistoryStat label="Shares">{fill.size.toLocaleString()}</HistoryStat>
                <div className="hidden md:block text-sm text-white/75 tabular-nums text-right">
                    {fill.size.toLocaleString()}
                </div>
                <HistoryStat label="Total">${total_usd.toFixed(2)}</HistoryStat>
                <div className="hidden md:block text-sm text-white tabular-nums text-right">
                    ${total_usd.toFixed(2)}
                </div>
                <HistoryStat label="When">{format_when(fill.createdAt)}</HistoryStat>
                <div className="hidden md:block text-sm text-white/50 text-right">
                    {format_when(fill.createdAt)}
                </div>
                <a
                    href={`${SOLSCAN_BASE}${fill.txSig}`}
                    target="_blank"
                    rel="noreferrer"
                    className="hidden md:flex text-white/40 hover:text-white p-2 items-center justify-end transition-colors"
                    aria-label="View transaction"
                >
                    <LuExternalLink className="size-4" />
                </a>
            </div>
        </div>
    );
}

function format_when(iso: string): string {
    const ts = new Date(iso).getTime();
    const diff_sec = Math.max(0, (Date.now() - ts) / 1000);
    if (diff_sec < 60) return 'just now';
    if (diff_sec < 3600) return `${Math.floor(diff_sec / 60)}m ago`;
    if (diff_sec < 86400) return `${Math.floor(diff_sec / 3600)}h ago`;
    if (diff_sec < 86400 * 7) return `${Math.floor(diff_sec / 86400)}d ago`;
    return new Date(iso).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
    });
}
