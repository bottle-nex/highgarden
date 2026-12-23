import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { LimitOrderDTO } from '@solmarket/types';
import { is_order_waiting } from '@solmarket/types';

interface OrdersState {
    open: LimitOrderDTO[];
    closed: LimitOrderDTO[];
    loading: boolean;

    /** started_at is when the snapshot request was sent. Live changes that
     *  came in after that time win over the snapshot. */
    hydrate: (
        snapshot: { open: LimitOrderDTO[]; closed: LimitOrderDTO[] },
        started_at?: number,
    ) => void;
    /** Puts one order in the right list. Used for API replies and live updates. */
    upsert: (order: LimitOrderDTO) => void;
    setLoading: (v: boolean) => void;
    reset: () => void;
}

/** When each order last changed through an upsert (live or API reply). */
const changed_at = new Map<string, number>();

/** Waiting orders are kept oldest first. Closed orders are newest first. */
export const useOrdersStore = create<OrdersState>()(
    devtools(
        (set) => ({
            open: [],
            closed: [],
            loading: false,

            hydrate: ({ open, closed }, started_at = 0) =>
                set(
                    (s) => {
                        const merged = new Map<string, LimitOrderDTO>();
                        for (const order of [...open, ...closed]) merged.set(order.id, order);
                        // A change that happened after the snapshot was asked for
                        // is newer than the snapshot, so keep our copy.
                        for (const order of [...s.open, ...s.closed]) {
                            if ((changed_at.get(order.id) ?? 0) > started_at) {
                                merged.set(order.id, order);
                            }
                        }
                        const all = [...merged.values()];
                        return {
                            open: all
                                .filter(is_order_waiting)
                                .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
                            closed: all
                                .filter((o) => !is_order_waiting(o))
                                .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                                .slice(0, 100),
                            loading: false,
                        };
                    },
                    false,
                    'orders/hydrate',
                ),

            upsert: (order) => {
                changed_at.set(order.id, Date.now());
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
                );
            },

            setLoading: (loading) => set({ loading }, false, 'orders/setLoading'),
            reset: () => {
                changed_at.clear();
                set({ open: [], closed: [], loading: false }, false, 'orders/reset');
            },
        }),
        { name: 'OrdersStore' },
    ),
);

export const selectOpenOrders = (s: OrdersState) => s.open;
export const selectClosedOrders = (s: OrdersState) => s.closed;
export const selectOrdersLoading = (s: OrdersState) => s.loading;
