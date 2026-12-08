import type { WithdrawalDTO } from '@solmarket/types';
import { SOLANA_NETWORK_LABEL, SOLANA_RPC_URL } from '@/lib/solana/network';

export function shorten(value: string): string {
    return value.length <= 16 ? value : `${value.slice(0, 8)}…${value.slice(-8)}`;
}

export function withdrawal_explorer_url(
    signature: string,
    network: WithdrawalDTO['network'],
): string {
    const url = new URL(`https://explorer.solana.com/tx/${signature}`);
    if (network && network !== 'mainnet-beta') url.searchParams.set('cluster', network);
    if (
        network === 'custom' &&
        (SOLANA_NETWORK_LABEL === 'localnet' || SOLANA_NETWORK_LABEL === 'custom')
    ) {
        url.searchParams.set('customUrl', SOLANA_RPC_URL);
    }
    return url.toString();
}
