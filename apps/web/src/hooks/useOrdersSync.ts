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
import { announce_wallet_changed } from '@/hooks/useWalletBalance';

/** How often the open orders are re-read, in case a live message was missed
 *  while the socket was down. */
const RESYNC_EVERY_MS = 30_000;

/** Reloads positions and wallet balances. Held money and shares change when
 *  an order is placed, cancelled or filled. */
export function refresh_holds(): void {
    announce_wallet_changed();
    portfolio_api
        .fetch_positions()
        .then((positions) => usePositionsStore.getState().hydrate(positions))
        .catch(() => {});
}

/** Re-reads the user's orders. Live updates that arrive during the read win. */
function load_orders(): void {
    const started_at = Date.now();
    orders_api
        .list()
        .then((snapshot) => useOrdersStore.getState().hydrate(snapshot, started_at))
        .catch(() => {});
}

/**
 * Loads the user's limit orders and keeps them live. The server pushes every
 * change to the user's socket, so fills show up even when the tab was closed
 * and reopened. The list is also re-read on a timer, when the tab becomes
 * visible again, and when the network comes back, so a missed message
 * cannot leave an order looking open.
 */
export function useOrdersSync(): void {
    const session = useUserSessionStore((s) => s.session);

    useEffect(() => {
        if (!session) {
            useOrdersStore.getState().reset();
            return;
        }
        load_orders();
        const timer = setInterval(load_orders, RESYNC_EVERY_MS);
        const on_visible = () => {
            if (document.visibilityState === 'visible') load_orders();
        };
        document.addEventListener('visibilitychange', on_visible);
        window.addEventListener('online', load_orders);
        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', on_visible);
            window.removeEventListener('online', load_orders);
        };
    }, [session]);

    useEffect(() => {
        if (!session) return;
        const on_update: ServerMessageHandler<SERVER_MESSAGE_TYPE.ORDER_UPDATE> = (msg) => {
            const { order, fill } = msg.payload;
            useOrdersStore.getState().upsert(order);
            if (fill) {
                toast.success(order.message, {
                    description: `${fill.size} shares at ${fill.priceCents}¢`,
                });
            }
            // Every change can move held money or shares, not only fills.
            refresh_holds();
        };
        SingletonSocket.on(SERVER_MESSAGE_TYPE.ORDER_UPDATE, on_update);
        return () => {
            SingletonSocket.off(SERVER_MESSAGE_TYPE.ORDER_UPDATE, on_update);
        };
    }, [session]);
}
