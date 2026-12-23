import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { LimitOrderDTO } from '@solmarket/types';
import { is_order_waiting } from '@solmarket/types';

interface OrdersState {
    open: LimitOrderDTO[];
    closed: LimitOrderDTO[];
    loading: boolean;

    hydrate: (snapshot: { open: LimitOrderDTO[]; closed: LimitOrderDTO[] }) => void;
    /** Puts one order in the right list. Used for API replies and live updates. */
    upsert: (order: LimitOrderDTO) => void;
    setLoading: (v: boolean) => void;
    reset: () => void;
}

/** Waiting orders are kept oldest first. Closed orders are newest first. */
export const useOrdersStore = create<OrdersState>()(
    devtools(
        (set) => ({
            open: [],
            closed: [],
            loading: false,

            hydrate: ({ open, closed }) =>
                set({ open, closed, loading: false }, false, 'orders/hydrate'),

            upsert: (order) =>
                set(
                    (s) => {
                        const open = s.open.filter((o) => o.id !== order.id);
                        const closed = s.closed.filter((o) => o.id !== order.id);
                        if (is_order_waiting(order)) {
                            return { open: [...open, order], closed };
                        }
                        return { open, closed: [order, ...closed].slice(0, 100) };
                    },
                    false,
                    'orders/upsert',
                ),

            setLoading: (loading) => set({ loading }, false, 'orders/setLoading'),
            reset: () => set({ open: [], closed: [], loading: false }, false, 'orders/reset'),
        }),
        { name: 'OrdersStore' },
    ),
);

export const selectOpenOrders = (s: OrdersState) => s.open;
export const selectClosedOrders = (s: OrdersState) => s.closed;
export const selectOrdersLoading = (s: OrdersState) => s.loading;
