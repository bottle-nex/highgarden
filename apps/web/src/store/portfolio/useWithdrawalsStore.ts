import { create } from 'zustand';
import type { WithdrawalDTO } from '@solmarket/types';
import portfolio_api from '@/lib/api/portfolio';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';

interface WithdrawalsState {
    accountId: string | null;
    rows: WithdrawalDTO[];
    loading: boolean;
    loaded: boolean;
    error: boolean;
    settlementVersion: number;
    refresh: () => Promise<void>;
    record: (accountId: string, row: WithdrawalDTO) => void;
}

function account_id(): string | null {
    const user = useUserSessionStore.getState().session?.user;
    return user?.token ? (user.id ?? null) : null;
}

export const useWithdrawalsStore = create<WithdrawalsState>()((set, get) => {
    let request: Promise<void> | null = null;

    function switch_account(accountId: string | null) {
        if (get().accountId === accountId) return;
        request = null;
        set({
            accountId,
            rows: [],
            loading: false,
            loaded: false,
            error: false,
            settlementVersion: 0,
        });
    }

    // Clear private rows synchronously when the authenticated account changes.
    useUserSessionStore.subscribe(() => switch_account(account_id()));

    function merge(rows: WithdrawalDTO[]) {
        set((state) => {
            const by_id = new Map(state.rows.map((row) => [row.id, row]));
            let settled = false;
            for (const row of rows) {
                const previous = by_id.get(row.id);
                // A list request can predate the result of a concurrent POST.
                if (previous && previous.status !== 'PROCESSING') continue;
                by_id.set(row.id, row);
                if (row.status !== 'PROCESSING') settled = true;
            }
            return {
                rows: [...by_id.values()],
                settlementVersion: state.settlementVersion + Number(settled),
            };
        });
    }

    return {
        accountId: account_id(),
        rows: [],
        loading: false,
        loaded: false,
        error: false,
        settlementVersion: 0,

        refresh: async () => {
            const owner = account_id();
            if (!owner) return;
            if (request) return request;
            const pending = portfolio_api
                .fetch_withdrawals()
                .then((rows) => {
                    if (request !== pending) return;
                    merge(rows);
                    set({ loaded: true, error: false });
                })
                .catch(() => {
                    if (request === pending) set({ error: true });
                })
                .finally(() => {
                    if (request !== pending) return;
                    request = null;
                    set({ loading: false });
                });
            request = pending;
            set({ loading: true });
            return pending;
        },

        record: (owner, row) => {
            if (owner === account_id()) merge([row]);
        },
    };
});
