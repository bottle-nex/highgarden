'use client';

import { useEffect } from 'react';
import { useWithdrawalsStore } from '@/store/portfolio/useWithdrawalsStore';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';

const POLL_INTERVAL_MS = 5_000;

export function useWithdrawalSync(): void {
    const session = useUserSessionStore((s) => s.session);
    const refresh = useWithdrawalsStore((s) => s.refresh);

    useEffect(() => {
        if (!session?.user?.id || !session.user.token) return;

        const refresh_visible = () => {
            if (document.visibilityState === 'visible') void refresh();
        };
        void refresh();
        const timer = setInterval(refresh_visible, POLL_INTERVAL_MS);
        window.addEventListener('focus', refresh_visible);
        document.addEventListener('visibilitychange', refresh_visible);

        return () => {
            clearInterval(timer);
            window.removeEventListener('focus', refresh_visible);
            document.removeEventListener('visibilitychange', refresh_visible);
        };
    }, [refresh, session]);
}
