import { isAxiosError } from 'axios';
import type { WithdrawalDTO } from '@solmarket/types';
import { apiClient } from '../client.axios';

export class WithdrawError extends Error {
    constructor(
        public readonly user_message: string,
        public readonly uncertain: boolean,
    ) {
        super(user_message);
        this.name = 'WithdrawError';
    }
}

const form_errors: Record<string, string> = {
    INVALID_DESTINATION: 'Enter a valid Solana wallet address.',
    AMOUNT_TOO_SMALL: 'Minimum withdrawal is 1 USDC.',
    AMOUNT_INVALID: 'Enter a valid USDC amount.',
    SELF_TRANSFER: 'You cannot withdraw to your own deposit address.',
    REQUEST_CONFLICT: 'This request belongs to a different withdrawal.',
};

class WithdrawApi {
    public async check_withdrawal(request_id: string): Promise<WithdrawalDTO | null> {
        const { data } = await apiClient.get<{ data: WithdrawalDTO | null }>(
            `/users/me/withdrawals/${encodeURIComponent(request_id)}`,
        );
        return data.data;
    }

    public async withdraw_usdc(input: {
        destination: string;
        ui_amount: number;
        request_id: string;
    }): Promise<WithdrawalDTO> {
        try {
            const { data } = await apiClient.post<{ data: WithdrawalDTO }>('/users/me/withdraw', {
                destination: input.destination,
                uiAmount: input.ui_amount,
                requestId: input.request_id,
            });
            return data.data;
        } catch (err: unknown) {
            if (!isAxiosError<{ error?: { code?: string } }>(err)) throw err;

            const status = err.response?.status;
            if (!status || status >= 500 || status === 408) {
                throw new WithdrawError(
                    'Status is unknown. Check the withdrawal before sending again.',
                    true,
                );
            }
            if (status === 401) {
                throw new WithdrawError('Please sign in to withdraw.', false);
            }
            if (status === 429) {
                throw new WithdrawError('Too many withdrawal requests. Try again later.', false);
            }

            const code = err.response?.data?.error?.code ?? '';
            throw new WithdrawError(form_errors[code] ?? 'Unable to submit the withdrawal.', false);
        }
    }
}

const withdraw_api = new WithdrawApi();
export default withdraw_api;
