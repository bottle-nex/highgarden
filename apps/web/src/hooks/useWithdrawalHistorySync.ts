'use client';
import { useEffect } from 'react';
import portfolio_api from '@/lib/api/portfolio';
import { useWithdrawalsStore } from '@/store/portfolio/useWithdrawalsStore';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';

const PENDING_REFRESH_MS = 5_000;
const HISTORY_REFRESH_MS = 30_000;

export function useWithdrawalHistorySync(): void {
    const user_id = useUserSessionStore((s) => s.session?.user?.id ?? null);

    useEffect(() => {
        useWithdrawalsStore.getState().scope(user_id);
        if (!user_id) return;

        let timer: ReturnType<typeof setTimeout> | undefined;
        let request: AbortController | null = null;
        let refresh_queued = false;
        let disposed = false;

        const refresh = async () => {
            clearTimeout(timer);
            if (disposed || document.hidden) return;
            if (request) {
                refresh_queued = true;
                return;
            }

            request = new AbortController();
            const version = useWithdrawalsStore.getState().refreshVersion;
            const is_current = () =>
                !disposed &&
                useUserSessionStore.getState().session?.user?.id === user_id &&
                useWithdrawalsStore.getState().refreshVersion === version;

            try {
                const rows = await portfolio_api.fetch_withdrawals(request.signal);
                if (is_current()) useWithdrawalsStore.getState().hydrate(user_id, rows);
            } catch {
                if (is_current()) {
                    useWithdrawalsStore.getState().setError(user_id, 'Couldn’t load withdrawals.');
                }
            } finally {
                request = null;
                if (!disposed && !document.hidden) {
                    const state = useWithdrawalsStore.getState();
                    const pending =
                        state.submission ||
                        state.withdrawals.some((row) => row.status === 'PROCESSING');
                    const delay = refresh_queued
                        ? 0
                        : pending
                          ? PENDING_REFRESH_MS
                          : HISTORY_REFRESH_MS;
                    refresh_queued = false;
                    timer = setTimeout(() => void refresh(), delay);
                }
            }
        };

        const unsubscribe = useWithdrawalsStore.subscribe((state, previous) => {
            if (state.userId === user_id && state.refreshVersion !== previous.refreshVersion) {
                void refresh();
            }
        });
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', refresh);
        void refresh();

        return () => {
            disposed = true;
            clearTimeout(timer);
            request?.abort();
            unsubscribe();
            window.removeEventListener('focus', refresh);
            document.removeEventListener('visibilitychange', refresh);
        };
    }, [user_id]);
}
