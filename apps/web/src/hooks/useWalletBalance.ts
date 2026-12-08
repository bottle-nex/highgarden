'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetch_user_wallet, type WalletSnapshot } from '@/lib/api/wallet';
import { useWithdrawalsStore } from '@/store/portfolio/useWithdrawalsStore';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';

interface State {
    data: WalletSnapshot | null;
    loading: boolean;
    error: string | null;
    refetch: () => Promise<void>;
}

interface WalletResult {
    userId: string;
    balanceVersion: number;
    data: WalletSnapshot | null;
    error: string | null;
    refreshing: boolean;
}

export function useWalletBalance(opts: { enabled: boolean }): State {
    const user_id = useUserSessionStore((s) => s.session?.user?.id ?? null);
    const balance_version = useWithdrawalsStore((s) =>
        s.userId === user_id ? s.balanceVersion : 0,
    );
    const [result, set_result] = useState<WalletResult | null>(null);
    const request = useRef(0);

    const load = useCallback(
        async (signal?: AbortSignal) => {
            if (!user_id) return;

            const id = ++request.current;
            const is_current = () =>
                !signal?.aborted &&
                id === request.current &&
                useUserSessionStore.getState().session?.user?.id === user_id;
            const settled = { userId: user_id, balanceVersion: balance_version, refreshing: false };
            try {
                const data = await fetch_user_wallet();
                if (is_current()) set_result({ ...settled, data, error: null });
            } catch (e) {
                if (is_current()) {
                    set_result((previous) => ({
                        ...settled,
                        data: previous?.userId === user_id ? previous.data : null,
                        error: e instanceof Error ? e.message : 'unknown error',
                    }));
                }
            }
        },
        [user_id, balance_version],
    );

    const refetch = useCallback(async () => {
        if (!user_id) return;
        set_result((previous) => ({
            userId: user_id,
            balanceVersion: balance_version,
            data: previous?.userId === user_id ? previous.data : null,
            error: null,
            refreshing: true,
        }));
        await load();
    }, [user_id, balance_version, load]);

    useEffect(() => {
        if (!opts.enabled || !user_id) return;
        const controller = new AbortController();
        void load(controller.signal);
        return () => controller.abort();
    }, [opts.enabled, user_id, load]);

    const current = result?.userId === user_id ? result : null;
    return {
        data: current?.data ?? null,
        loading:
            !!user_id &&
            (!!current?.refreshing ||
                (opts.enabled && current?.balanceVersion !== balance_version)),
        error: current?.balanceVersion === balance_version ? current.error : null,
        refetch,
    };
}
