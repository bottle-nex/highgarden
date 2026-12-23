'use client';
import { JSX, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import orders_api, { OrderError } from '@/lib/api/orders';
import { refresh_positions } from '@/hooks/useOrdersSync';
import { selectOpenOrders, useOrdersStore } from '@/store/orders/useOrdersStore';
import EmptyTabState from './EmptyTabState';
import { OrderRow } from './OrderRows';

export default function OpenOrdersTable(): JSX.Element {
    const open = useOrdersStore(selectOpenOrders);
    const upsert = useOrdersStore((s) => s.upsert);
    const [busy, set_busy] = useState<string | 'all' | null>(null);

    const cancel_one = async (order_id: string) => {
        set_busy(order_id);
        try {
            const order = await orders_api.cancel(order_id);
            upsert(order);
            toast.success(order.message);
            refresh_positions();
        } catch (err) {
            toast.error(err instanceof OrderError ? err.message : 'Could not cancel. Try again.');
        } finally {
            set_busy(null);
        }
    };

    const cancel_all = async () => {
        set_busy('all');
        try {
            const orders = await orders_api.cancel_all();
            orders.forEach(upsert);
            toast.success(`Cancelled ${orders.length} order${orders.length === 1 ? '' : 's'}`);
            refresh_positions();
        } catch (err) {
            toast.error(err instanceof OrderError ? err.message : 'Could not cancel. Try again.');
        } finally {
            set_busy(null);
        }
    };

    if (open.length === 0) return <EmptyTabState label="Open orders" />;

    return (
        <TooltipProvider delay={150}>
            <div className="mt-5">
                <div className="flex items-center justify-between px-3 pb-3">
                    <p className="text-xs text-white/50">
                        <Tooltip>
                            <TooltipTrigger
                                render={(props) => (
                                    <span
                                        {...props}
                                        className="underline decoration-dotted underline-offset-4 cursor-help"
                                    >
                                        Held
                                    </span>
                                )}
                            />
                            <TooltipContent>
                                Money or shares set aside for an order. You cannot spend or sell
                                them until the order closes.
                            </TooltipContent>
                        </Tooltip>{' '}
                        stays reserved until an order is filled, cancelled, or closed.
                    </p>
                    <Button
                        variant="outline"
                        size="sm"
                        disabled={busy !== null}
                        onClick={cancel_all}
                        className="rounded-md"
                    >
                        {busy === 'all' ? 'Cancelling…' : 'Cancel all'}
                    </Button>
                </div>
                {open.map((order) => (
                    <OrderRow
                        key={order.id}
                        order={order}
                        action={
                            <Button
                                variant="outline"
                                size="sm"
                                disabled={busy !== null || order.cancelling}
                                onClick={() => cancel_one(order.id)}
                                className="rounded-md"
                            >
                                {order.cancelling
                                    ? 'Cancelling…'
                                    : busy === order.id
                                      ? '…'
                                      : 'Cancel'}
                            </Button>
                        }
                    />
                ))}
            </div>
        </TooltipProvider>
    );
}
