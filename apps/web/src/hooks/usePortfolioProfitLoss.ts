'use client';
import { useEffect, useMemo, useState } from 'react';
import { useSession } from 'next-auth/react';
import type { ProfitLossDTO, ProfitTimeRange } from '@solmarket/types';
import portfolio_api from '@/lib/api/portfolio';
import { usePositionsStore } from '@/store/portfolio/usePositionsStore';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';

type Result = { status: 'success'; data: ProfitLossDTO } | { status: 'error' };
type State = Result | { status: 'signed-out' | 'loading' };

export function usePortfolioProfitLoss(range: ProfitTimeRange): State {
    const { status: session_status } = useSession();
    const token = useUserSessionStore((s) => s.session?.user?.token);
    const revision = usePositionsStore((s) => s.revision);
    const request = useMemo(() => ({ token, range, revision }), [token, range, revision]);
    const [response, set_response] = useState<{ request: typeof request; result: Result } | null>(
        null,
    );

    useEffect(() => {
        if (!request.token) return;
        const controller = new AbortController();
        portfolio_api
            .fetch_profit_loss(request.range, controller.signal)
            .then((data) => {
                if (!controller.signal.aborted) {
                    set_response({ request, result: { status: 'success', data } });
                }
            })
            .catch(() => {
                if (!controller.signal.aborted) {
                    set_response({ request, result: { status: 'error' } });
                }
            });
        return () => controller.abort();
    }, [request]);

    if (!token) return { status: session_status === 'loading' ? 'loading' : 'signed-out' };
    return response?.request === request ? response.result : { status: 'loading' };
}
