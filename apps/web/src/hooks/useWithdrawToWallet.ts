'use client';

import { useCallback, useRef, useState } from 'react';
import type { WithdrawalDTO } from '@solmarket/types';
import withdraw_api, { WithdrawError } from '@/lib/api/withdraw';
import { useWithdrawalsStore } from '@/store/portfolio/useWithdrawalsStore';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';
import { withdrawal_failure_message } from '@/utils/withdrawals';
import { useWithdrawalSync } from './useWithdrawalSync';

type WithdrawPhase =
    | 'idle'
    | 'submitting'
    | 'processing'
    | 'checking'
    | 'success'
    | 'error'
    | 'uncertain';

interface Submission {
    accountId: string;
    phase: WithdrawPhase;
    requestId: string;
    result?: WithdrawalDTO;
    error?: string;
}

export function useWithdrawToWallet() {
    useWithdrawalSync();
    const account_id = useUserSessionStore((s) => s.session?.user?.id);
    const [submission, set_submission] = useState<Submission | null>(null);
    const submitting = useRef(false);

    const current = submission?.accountId === account_id ? submission : null;
    const result =
        useWithdrawalsStore((s) => s.rows.find((row) => row.id === current?.result?.id)) ??
        current?.result ??
        null;
    let phase = current?.phase ?? 'idle';
    let error = current?.error ?? null;
    if (result?.status === 'COMPLETED') phase = 'success';
    if (result?.status === 'FAILED') {
        phase = 'error';
        error = withdrawal_failure_message(result.failureCode);
    }

    const reset = useCallback(() => set_submission(null), []);

    const withdraw = useCallback(
        async ({ destination, ui_amount }: { destination: string; ui_amount: number }) => {
            if (!account_id || submitting.current) return;
            const request_id = crypto.randomUUID();
            submitting.current = true;
            set_submission({ accountId: account_id, phase: 'submitting', requestId: request_id });

            const store = useWithdrawalsStore.getState();
            try {
                const result = await withdraw_api.withdraw_usdc({
                    destination,
                    ui_amount,
                    request_id,
                });
                store.record(account_id, result);
                set_submission({
                    accountId: account_id,
                    phase: 'processing',
                    requestId: request_id,
                    result,
                });
            } catch (err) {
                const known = err instanceof WithdrawError;
                const uncertain = !known || err.uncertain;
                set_submission({
                    accountId: account_id,
                    requestId: request_id,
                    phase: uncertain ? 'uncertain' : 'error',
                    error: known
                        ? err.user_message
                        : 'Status is unknown. Check the withdrawal before sending again.',
                });
            } finally {
                submitting.current = false;
                if (useUserSessionStore.getState().session?.user?.id === account_id) {
                    void store.refresh();
                }
            }
        },
        [account_id],
    );

    const check = useCallback(async () => {
        if (!current || current.phase !== 'uncertain' || submitting.current) return;
        submitting.current = true;
        set_submission({ ...current, phase: 'checking', error: undefined });
        try {
            const result = await withdraw_api.check_withdrawal(current.requestId);
            if (result) {
                useWithdrawalsStore.getState().record(current.accountId, result);
                set_submission({ ...current, phase: 'processing', result, error: undefined });
            } else {
                set_submission({
                    ...current,
                    error: 'No withdrawal record yet. Check again or look in Portfolio History.',
                });
            }
        } catch {
            set_submission({
                ...current,
                error: 'Couldn’t check this withdrawal. Try checking again.',
            });
        } finally {
            submitting.current = false;
        }
    }, [current]);

    return { phase, error, result, withdraw, check, reset };
}
