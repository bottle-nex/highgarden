'use client';
import { JSX } from 'react';
import { selectClosedOrders, useOrdersStore } from '@/store/orders/useOrdersStore';
import { OrderRow } from './OrderRows';

/** Closed limit orders: filled, partly filled, cancelled or expired, with the reason. */
export default function OrderHistoryList(): JSX.Element | null {
    const closed = useOrdersStore(selectClosedOrders);
    if (closed.length === 0) return null;
    return (
        <div className="mt-5">
            <p className="px-3 pb-2 text-[10px] font-medium uppercase tracking-[0.14em] text-white/40">
                Limit orders
            </p>
            {closed.map((order) => (
                <OrderRow key={order.id} order={order} />
            ))}
        </div>
    );
}
