import type { FillDTO, WithdrawalDTO, WithdrawalFailure } from '@solmarket/types';

const usdc_whole = new Intl.NumberFormat('en-US');

export function shorten_withdrawal_address(address: string): string {
    return address.length <= 16 ? address : `${address.slice(0, 8)}…${address.slice(-8)}`;
}

export function format_withdrawal_amount(amount: string): string {
    const [whole, fraction = ''] = amount.split('.');
    const decimals = fraction.replace(/0+$/, '').padEnd(2, '0');
    return `${usdc_whole.format(BigInt(whole))}.${decimals} USDC`;
}

const failure_details: Record<WithdrawalFailure, string> = {
    USER_NO_WALLET: 'Your custodial wallet is unavailable.',
    NO_USDC_ACCOUNT: 'You have no USDC balance to withdraw.',
    INSUFFICIENT_BALANCE: 'The amount exceeds your USDC balance.',
    PREPARATION_FAILED: 'The transfer could not be prepared.',
    TRANSACTION_FAILED: 'The transfer failed on Solana.',
    EXPIRED: 'The transfer expired before it landed on Solana.',
};

export function withdrawal_failure_message(code: WithdrawalFailure | null): string {
    const detail = code ? failure_details[code] : 'The transfer could not be completed.';
    return `${detail} No USDC was withdrawn.`;
}

type HistoryEntry = { kind: 'fill'; entry: FillDTO } | { kind: 'withdrawal'; entry: WithdrawalDTO };

export function portfolio_history(
    fills: FillDTO[],
    withdrawals: WithdrawalDTO[],
    search: string,
): HistoryEntry[] {
    const query = search.trim().toLowerCase();
    const amount_query = query
        .replace(/^\$\s*/, '')
        .replace(/,/g, '')
        .replace(/\s*usdc$/, '');
    const entries: HistoryEntry[] = [
        ...fills
            .filter((fill) => fill.marketName.toLowerCase().includes(query))
            .map((entry) => ({ kind: 'fill' as const, entry })),
        ...withdrawals
            .filter((row) => {
                const address = row.destination.toLowerCase();
                const amount = format_withdrawal_amount(row.amount).toLowerCase();
                return (
                    address.includes(query) ||
                    shorten_withdrawal_address(address).includes(query.replace(/\.\.\./g, '…')) ||
                    amount.includes(query) ||
                    (amount_query !== '' && row.amount.includes(amount_query))
                );
            })
            .map((entry) => ({ kind: 'withdrawal' as const, entry })),
    ];
    return entries.sort((a, b) => b.entry.createdAt.localeCompare(a.entry.createdAt));
}
