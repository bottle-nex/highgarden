import type { LimitOrderDTO, PlaceLimitOrderBody } from '@solmarket/types';
import { apiClient } from '../client.axios';

export interface OrdersSnapshot {
    open: LimitOrderDTO[];
    closed: LimitOrderDTO[];
}

export class OrderError extends Error {
    public readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.code = code;
        this.name = 'OrderError';
    }
}

/** Turns an axios failure into an OrderError with the server's plain message. */
function to_order_error(err: unknown): OrderError {
    const data = (err as { response?: { data?: { message?: string; error?: { code?: string } } } })
        ?.response?.data;
    return new OrderError(
        data?.error?.code ?? 'NETWORK',
        data?.message ?? 'Something went wrong. Please try again.',
    );
}

class OrdersApi {
    public async list(): Promise<OrdersSnapshot> {
        const { data } = await apiClient.get('/orders');
        return (data?.data as OrdersSnapshot) ?? { open: [], closed: [] };
    }

    public async place(body: PlaceLimitOrderBody): Promise<LimitOrderDTO> {
        try {
            const { data } = await apiClient.post('/orders', body);
            return data.data as LimitOrderDTO;
        } catch (err) {
            throw to_order_error(err);
        }
    }

    public async cancel(order_id: string): Promise<LimitOrderDTO> {
        try {
            const { data } = await apiClient.delete(`/orders/${order_id}`);
            return data.data as LimitOrderDTO;
        } catch (err) {
            throw to_order_error(err);
        }
    }

    public async cancel_all(): Promise<LimitOrderDTO[]> {
        try {
            const { data } = await apiClient.delete('/orders');
            return (data.data as LimitOrderDTO[]) ?? [];
        } catch (err) {
            throw to_order_error(err);
        }
    }
}

const orders_api = new OrdersApi();
export default orders_api;
