'use client';
import { useEffect } from 'react';
import { toast } from 'sonner';
import { SERVER_MESSAGE_TYPE, type ServerMessageHandler } from '@solmarket/types';
import orders_api from '@/lib/api/orders';
import portfolio_api from '@/lib/api/portfolio';
import SingletonSocket from '@/lib/socket/singleton-socket';
import { useOrdersStore } from '@/store/orders/useOrdersStore';
import { usePositionsStore } from '@/store/portfolio/usePositionsStore';
import { useUserSessionStore } from '@/store/user/useUserSessionStore';

/** Reloads positions. Held shares change when an order is placed or closes. */
export function refresh_positions(): void {
    portfolio_api
        .fetch_positions()
        .then((positions) => usePositionsStore.getState().hydrate(positions))
        .catch(() => {});
}

/**
 * Loads the user's limit orders and keeps them live. The server pushes every
 * change to the user's socket, so fills show up even when the tab was closed
 * and reopened.
 */
export function useOrdersSync(): void {
    const session = useUserSessionStore((s) => s.session);
    const hydrate = useOrdersStore((s) => s.hydrate);
    const reset = useOrdersStore((s) => s.reset);

    useEffect(() => {
        if (!session) {
            reset();
            return;
        }
        let cancelled = false;
        orders_api
            .list()
            .then((snapshot) => {
                if (!cancelled) hydrate(snapshot);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [session, hydrate, reset]);

    useEffect(() => {
        if (!session) return;
        const on_update: ServerMessageHandler<SERVER_MESSAGE_TYPE.ORDER_UPDATE> = (msg) => {
            const { order, fill } = msg.payload;
            useOrdersStore.getState().upsert(order);
            if (fill) {
                toast.success(order.message, {
                    description: `${fill.size} shares at ${fill.priceCents}¢`,
                });
                refresh_positions();
            } else if (order.status !== 'OPEN' && order.status !== 'PARTIALLY_FILLED') {
                refresh_positions();
            }
        };
        SingletonSocket.on(SERVER_MESSAGE_TYPE.ORDER_UPDATE, on_update);
        return () => {
            SingletonSocket.off(SERVER_MESSAGE_TYPE.ORDER_UPDATE, on_update);
        };
    }, [session]);
}
