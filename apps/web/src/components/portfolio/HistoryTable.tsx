'use client';
import { JSX, ReactNode, useMemo } from 'react';
import { LuExternalLink } from 'react-icons/lu';
import type { FillDTO, WithdrawalDTO, WithdrawalStatus } from '@solmarket/types';
import { Outcome, Side } from '@solmarket/types';
import { cn } from '@/lib/utils';
import { selectAllFills, selectFillsLoading, useFillsStore } from '@/store/portfolio/useFillsStore';
import { useWithdrawalsStore } from '@/store/portfolio/useWithdrawalsStore';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';
import EmptyTabState from './EmptyTabState';
import { localize_market_title } from '@/utils/localize-et';

import { shorten, withdrawal_explorer_url } from './withdrawal-display';

const COLUMN_HEADERS = ['Market / destination', 'Action', 'Price', 'Shares', 'Total', 'When'];
const ROW_CLASS =
    'flex flex-col gap-y-3 md:grid md:grid-cols-[3fr_1fr_1fr_1fr_1fr_1fr_56px] md:gap-x-4 md:items-center px-2 py-4 md:py-3 border-t border-white/[0.06] hover:bg-white/[0.015] transition-colors';
const EMPTY_WITHDRAWALS: WithdrawalDTO[] = [];
const WHOLE_AMOUNT_FORMAT = new Intl.NumberFormat('en-US');
const WITHDRAWAL_STATUS: Record<WithdrawalStatus, { label: string; className: string }> = {
    PROCESSING: { label: 'Processing', className: 'bg-white/8 text-white/75' },
    COMPLETED: { label: 'Completed', className: 'bg-emerald-600/90 text-white' },
    FAILED: { label: 'Failed', className: 'bg-rose-500/90 text-white' },
};

const SOLSCAN_BASE = 'https://solscan.io/tx/';

export default function HistoryTable({ search }: { search: string }): JSX.Element {
    const fills = useFillsStore(selectAllFills);
    const fills_loading = useFillsStore(selectFillsLoading);
    const fills_error = useFillsStore((s) => s.error);
    const user_id = useUserSessionStore((s) => s.session?.user?.id ?? null);
    const withdrawals = useWithdrawalsStore((s) =>
        s.userId === user_id ? s.withdrawals : EMPTY_WITHDRAWALS,
    );
    const withdrawals_error = useWithdrawalsStore((s) => (s.userId === user_id ? s.error : null));
    const withdrawals_loaded = useWithdrawalsStore((s) => s.userId === user_id && s.loaded);

    const rows = useMemo(() => {
        const query = search
            .trim()
            .toLowerCase()
            .replace(/\.\.\./g, '…');
        const amount_query = query.replace(/usdc|[$,\s]/g, '');
        const trades = fills
            .filter((fill) => fill.marketName.toLowerCase().includes(query))
            .map((fill) => ({
                key: `fill-${fill.id}`,
                createdAt: fill.createdAt,
                fill,
            }));
        const transfers = withdrawals.flatMap((withdrawal) => {
            const amount = format_withdrawal_amount(withdrawal.amount);
            const destination = shorten(withdrawal.destination);
            const matches =
                !query ||
                withdrawal.destination.toLowerCase().includes(query) ||
                destination.toLowerCase().includes(query) ||
                (amount_query && amount.replaceAll(',', '').includes(amount_query));

            return matches
                ? [
                      {
                          key: `withdrawal-${withdrawal.id}`,
                          createdAt: withdrawal.createdAt,
                          withdrawal,
                          amount,
                          destination,
                      },
                  ]
                : [];
        });

        return [...trades, ...transfers].sort(
            (a, b) =>
                Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.key.localeCompare(b.key),
        );
    }, [fills, withdrawals, search]);

    const loading = fills_loading || (!!user_id && !withdrawals_loaded && !withdrawals_error);
    const load_error =
        fills_error && withdrawals_error
            ? 'Couldn’t load History.'
            : fills_error
              ? 'Couldn’t load trades.'
              : withdrawals_error;

    return (
        <>
            {load_error && (
                <p role="alert" className="mt-5 text-sm text-white/60">
                    {load_error}
                </p>
            )}
            {rows.length === 0 && loading && (
                <div
                    role="status"
                    className="mt-6 py-16 text-center text-white/40 text-sm border border-white/8 bg-dark-base rounded-lg"
                >
                    Loading history…
                </div>
            )}
            {rows.length === 0 && !loading && !load_error && <EmptyTabState label="History" />}
            {rows.length > 0 && (
                <div className="mt-5">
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
                    {rows.map((row) =>
                        'fill' in row ? (
                            <HistoryRow key={row.key} fill={row.fill} />
                        ) : (
                            <WithdrawalRow
                                key={row.key}
                                withdrawal={row.withdrawal}
                                amount={row.amount}
                                destination={row.destination}
                            />
                        ),
                    )}
                </div>
            )}
        </>
    );
}

function TransactionLink({
    href,
    mobile = false,
}: {
    href: string;
    mobile?: boolean;
}): JSX.Element {
    return (
        <a
            href={href}
            target="_blank"
            rel="noreferrer"
            className={cn(
                'text-white/40 hover:text-white',
                mobile
                    ? 'md:hidden p-1 shrink-0'
                    : 'hidden md:flex p-2 items-center justify-end transition-colors',
            )}
            aria-label="View transaction"
        >
            <LuExternalLink className="size-4" />
        </a>
    );
}

function WithdrawalRow({
    withdrawal,
    amount,
    destination,
}: {
    withdrawal: WithdrawalDTO;
    amount: string;
    destination: string;
}): JSX.Element {
    const status = WITHDRAWAL_STATUS[withdrawal.status];
    const badge = (
        <span
            className={cn(
                'inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold',
                status.className,
            )}
        >
            {status.label}
        </span>
    );
    const href =
        withdrawal.status === 'COMPLETED' && withdrawal.txSignature
            ? withdrawal_explorer_url(withdrawal.txSignature, withdrawal.network)
            : null;
    const when = (
        <time
            dateTime={withdrawal.createdAt}
            title={new Date(withdrawal.createdAt).toLocaleString()}
        >
            {format_when(withdrawal.createdAt)}
        </time>
    );

    return (
        <div className={ROW_CLASS}>
            <div className="flex items-start justify-between gap-x-3 md:block min-w-0">
                <div>
                    <p className="text-sm text-white font-medium md:font-normal">Withdrawal</p>
                    <p className="text-xs text-white/60 font-mono" title={withdrawal.destination}>
                        {destination}
                    </p>
                    {withdrawal.status === 'FAILED' && (
                        <p className="mt-1 text-xs text-white/60">Funds stayed in your balance.</p>
                    )}
                </div>
                {href && <TransactionLink href={href} mobile />}
            </div>
            <div className="grid grid-cols-2 gap-y-3 gap-x-4 md:contents">
                <HistoryStat label="Status">{badge}</HistoryStat>
                <div className="hidden md:flex items-center justify-end">{badge}</div>
                <div className="hidden md:block md:col-span-2" />
                <HistoryStat label="Amount">{amount} USDC</HistoryStat>
                <div className="hidden md:block text-sm text-white tabular-nums text-right">
                    {amount} USDC
                </div>
                <HistoryStat label="When">{when}</HistoryStat>
                <div className="hidden md:block text-sm text-white/50 text-right">{when}</div>
                {href && <TransactionLink href={href} />}
            </div>
        </div>
    );
}

function format_withdrawal_amount(amount: string): string {
    const [whole = '0', fraction = ''] = amount.split('.');
    const decimals = fraction.replace(/0+$/, '').padEnd(2, '0');
    return `${WHOLE_AMOUNT_FORMAT.format(BigInt(whole))}.${decimals}`;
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
        <div className={ROW_CLASS}>
            <div className="flex items-start justify-between gap-x-3 md:block min-w-0">
                <p className="text-sm text-white truncate font-medium md:font-normal flex-1">
                    {localize_market_title(fill.marketName)}
                </p>
                <TransactionLink href={`${SOLSCAN_BASE}${fill.txSig}`} mobile />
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
                <TransactionLink href={`${SOLSCAN_BASE}${fill.txSig}`} />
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
