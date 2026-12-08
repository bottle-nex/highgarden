import { create } from 'zustand';
import type { WithdrawalDTO } from '@solmarket/types';

interface WithdrawalsState {
    userId: string | null;
    withdrawals: WithdrawalDTO[];
    loaded: boolean;
    error: string | null;
    submission: symbol | null;
    refreshVersion: number;
    balanceVersion: number;
    scope: (user_id: string | null) => void;
    hydrate: (user_id: string, withdrawals: WithdrawalDTO[]) => void;
    setError: (user_id: string, message: string) => void;
    beginSubmission: (user_id: string, submission: symbol) => boolean;
    finishSubmission: (submission: symbol, withdrawal?: WithdrawalDTO) => void;
}

const initial_state = {
    withdrawals: [],
    loaded: false,
    error: null,
    submission: null,
    refreshVersion: 0,
    balanceVersion: 0,
};

export const useWithdrawalsStore = create<WithdrawalsState>()((set, get) => ({
    ...initial_state,
    userId: null,

    scope: (user_id) => {
        if (get().userId !== user_id) set({ ...initial_state, userId: user_id });
    },

    hydrate: (user_id, withdrawals) => {
        const state = get();
        if (state.userId !== user_id) return;

        const previous = new Map(state.withdrawals.map((row) => [row.id, row]));
        const settled = withdrawals.some((row) => {
            if (row.status === 'PROCESSING') return false;
            const prior = previous.get(row.id);
            return prior?.status === 'PROCESSING' || (!prior && state.loaded);
        });
        set({
            withdrawals,
            loaded: true,
            error: null,
            balanceVersion: state.balanceVersion + Number(settled),
        });
    },

    setError: (user_id, message) => {
        if (get().userId === user_id) set({ error: message });
    },

    beginSubmission: (user_id, submission) => {
        get().scope(user_id);
        const state = get();
        if (state.submission) return false;
        set({ submission, refreshVersion: state.refreshVersion + 1 });
        return true;
    },

    finishSubmission: (submission, withdrawal) => {
        const state = get();
        if (state.submission !== submission) return;

        const previous = state.withdrawals.find((row) => row.id === withdrawal?.id);
        const should_merge = withdrawal && (!previous || previous.status === 'PROCESSING');
        set({
            submission: null,
            refreshVersion: state.refreshVersion + 1,
            balanceVersion: state.balanceVersion + Number(withdrawal?.status !== 'PROCESSING'),
            withdrawals: should_merge
                ? [...state.withdrawals.filter((row) => row.id !== withdrawal.id), withdrawal]
                : state.withdrawals,
        });
    },
}));
