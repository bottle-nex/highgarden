'use client';

import { useCallback, useRef, useState } from 'react';
import type { WithdrawalDTO } from '@solmarket/types';
import withdraw_api, { WithdrawError } from '@/lib/api/withdraw';
import { useWithdrawalsStore } from '@/store/portfolio/useWithdrawalsStore';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';
import { withdrawal_failure_message } from '@/utils/withdrawals';
import { USDC_DECIMALS } from '@/lib/solana/network';
import { useWithdrawalSync } from './useWithdrawalSync';

type WithdrawPhase = 'idle' | 'submitting' | 'processing' | 'success' | 'error' | 'uncertain';

interface Submission {
    accountId: string;
    phase: WithdrawPhase;
    result?: WithdrawalDTO;
    error?: string;
}

function load_request_id(key: string): string | null {
    try {
        return sessionStorage.getItem(key);
    } catch {
        return null;
    }
}

function store_request_id(key: string, id: string | null): void {
    try {
        if (id) sessionStorage.setItem(key, id);
        else sessionStorage.removeItem(key);
    } catch {
        // The dialog also keeps the request ID in memory when storage is unavailable.
    }
}

export function useWithdrawToWallet() {
    useWithdrawalSync();
    const account_id = useUserSessionStore((s) => s.session?.user?.id);
    const [submission, set_submission] = useState<Submission | null>(null);
    const request_ids = useRef(new Map<string, string>());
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
            const input_key = `withdrawal:${account_id}:${destination}:${Math.round(ui_amount * 10 ** USDC_DECIMALS)}`;
            const retry_id = request_ids.current.get(input_key) ?? load_request_id(input_key);
            const request_id = retry_id ?? crypto.randomUUID();
            request_ids.current.set(input_key, request_id);
            store_request_id(input_key, request_id);
            submitting.current = true;
            set_submission({ accountId: account_id, phase: 'submitting' });

            const store = useWithdrawalsStore.getState();
            try {
                const result = await withdraw_api.withdraw_usdc({
                    destination,
                    ui_amount,
                    request_id,
                });
                request_ids.current.delete(input_key);
                store_request_id(input_key, null);
                store.record(account_id, result);
                set_submission({ accountId: account_id, phase: 'processing', result });
            } catch (err) {
                const known = err instanceof WithdrawError;
                const uncertain = Boolean(retry_id) || !known || err.uncertain;
                if (!uncertain) {
                    request_ids.current.delete(input_key);
                    store_request_id(input_key, null);
                }
                set_submission({
                    accountId: account_id,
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

    return { phase, error, result, withdraw, reset };
}
