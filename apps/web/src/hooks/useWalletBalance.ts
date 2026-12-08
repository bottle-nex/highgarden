'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetch_user_wallet, type WalletSnapshot } from '@/lib/api/wallet';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';
import { useWithdrawalsStore } from '@/store/portfolio/useWithdrawalsStore';

interface State {
    data: WalletSnapshot | null;
    loading: boolean;
    error: string | null;
    refetch: () => Promise<void>;
}

interface WalletRead {
    accountId: string;
    token: string;
    settlementVersion: number;
    data: WalletSnapshot | null;
    error: string | null;
}

export function useWalletBalance(opts: { enabled: boolean }): State {
    const [snapshot, set_snapshot] = useState<WalletRead | null>(null);
    const [manual_refresh, set_manual_refresh] = useState<string | null>(null);
    const request = useRef(0);
    const user = useUserSessionStore((s) => s.session?.user);
    const account_id = user?.id;
    const token = user?.token;
    const settlement_version = useWithdrawalsStore((s) =>
        s.accountId === account_id ? s.settlementVersion : 0,
    );

    const load = useCallback(async () => {
        if (!opts.enabled || !account_id || !token) return;
        const id = ++request.current;
        const is_current = () => {
            const active = useUserSessionStore.getState().session?.user;
            return id === request.current && active?.id === account_id && active.token === token;
        };
        const read = { accountId: account_id, token, settlementVersion: settlement_version };
        try {
            const data = await fetch_user_wallet();
            if (is_current()) set_snapshot({ ...read, data, error: null });
        } catch (err) {
            if (is_current()) {
                set_snapshot((previous) => ({
                    ...read,
                    data: previous?.accountId === account_id ? previous.data : null,
                    error: err instanceof Error ? err.message : 'unknown error',
                }));
            }
        } finally {
            if (is_current()) set_manual_refresh(null);
        }
    }, [opts.enabled, account_id, token, settlement_version]);

    useEffect(() => {
        void load();
        return () => {
            request.current += 1;
        };
    }, [load]);

    const refetch = useCallback(async () => {
        if (!opts.enabled || !account_id || !token) return;
        set_manual_refresh(token);
        await load();
    }, [opts.enabled, account_id, token, load]);

    const current = opts.enabled && token && snapshot?.accountId === account_id ? snapshot : null;
    const loading = Boolean(
        opts.enabled &&
        account_id &&
        token &&
        (manual_refresh === token ||
            current?.token !== token ||
            current.settlementVersion !== settlement_version),
    );
    return {
        data: current?.data ?? null,
        loading,
        error: loading ? null : (current?.error ?? null),
        refetch,
    };
}
