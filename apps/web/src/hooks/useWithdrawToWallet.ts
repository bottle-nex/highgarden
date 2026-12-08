'use client';
import { useCallback, useState } from 'react';
import type { WithdrawalDTO } from '@solmarket/types';
import withdraw_api, { WithdrawError } from '@/lib/api/withdraw';
import { useWithdrawalsStore } from '@/store/portfolio/useWithdrawalsStore';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';

type WithdrawPhase = 'idle' | 'submitting' | 'processing' | 'success' | 'error' | 'unknown';

interface SubmissionState {
    userId: string | null;
    phase: WithdrawPhase;
    error: string | null;
    withdrawal: WithdrawalDTO | null;
}

const IDLE: SubmissionState = { userId: null, phase: 'idle', error: null, withdrawal: null };

export function useWithdrawToWallet() {
    const user_id = useUserSessionStore((s) => s.session?.user?.id ?? null);
    const [submission, set_submission] = useState<SubmissionState>(IDLE);
    const current = submission.userId === user_id ? submission : IDLE;
    const active = useWithdrawalsStore((s) => s.userId === user_id && s.submission !== null);
    const tracked = useWithdrawalsStore((s) =>
        s.userId === user_id
            ? s.withdrawals.find((row) => row.id === current.withdrawal?.id)
            : undefined,
    );
    const withdrawal = tracked ?? current.withdrawal;
    let { phase, error } = current;
    if (withdrawal?.status === 'COMPLETED') phase = 'success';
    if (withdrawal?.status === 'FAILED') {
        phase = 'error';
        error = 'Withdrawal failed. Funds stayed in your balance.';
    }
    if (phase === 'idle' && active) phase = 'submitting';

    const reset = useCallback(() => set_submission(IDLE), []);

    const withdraw = useCallback(
        async ({ destination, ui_amount }: { destination: string; ui_amount: number }) => {
            if (!user_id || useUserSessionStore.getState().session?.user?.id !== user_id) return;
            const store = useWithdrawalsStore.getState();
            const request = Symbol();
            if (!store.beginSubmission(user_id, request)) return;

            set_submission({ ...IDLE, userId: user_id, phase: 'submitting' });
            let result: WithdrawalDTO | undefined;
            try {
                result = await withdraw_api.withdraw_usdc({ destination, ui_amount });
                set_submission({
                    ...IDLE,
                    userId: user_id,
                    phase: 'processing',
                    withdrawal: result,
                });
            } catch (err) {
                const rejected = err instanceof WithdrawError && err.reason !== 'UNCONFIRMED';
                set_submission({
                    ...IDLE,
                    userId: user_id,
                    phase: rejected ? 'error' : 'unknown',
                    error:
                        err instanceof WithdrawError
                            ? err.user_message
                            : 'We couldn’t confirm the outcome. Check Portfolio History before withdrawing again.',
                });
            } finally {
                store.finishSubmission(request, result);
            }
        },
        [user_id],
    );

    return { phase, error, withdrawal, withdraw, reset };
}
