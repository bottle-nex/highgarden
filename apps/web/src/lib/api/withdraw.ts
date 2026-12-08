import { isAxiosError } from 'axios';
import type { WithdrawalDTO } from '@solmarket/types';
import { apiClient } from '../client.axios';

export type WithdrawErrorReason =
    | 'USER_NO_WALLET'
    | 'INVALID_DESTINATION'
    | 'INSUFFICIENT_BALANCE'
    | 'AMOUNT_TOO_SMALL'
    | 'AMOUNT_INVALID'
    | 'SELF_TRANSFER'
    | 'NO_USDC_ACCOUNT'
    | 'NOT_AUTHORIZED'
    | 'RPC_FAILED'
    | 'UNCONFIRMED'
    | 'UNKNOWN';

export class WithdrawError extends Error {
    public readonly reason: WithdrawErrorReason;
    public readonly user_message: string;

    constructor(reason: WithdrawErrorReason, technical_message: string, user_message: string) {
        super(technical_message);
        this.reason = reason;
        this.user_message = user_message;
        this.name = 'WithdrawError';
    }
}

class WithdrawApi {
    public async withdraw_usdc(input: {
        destination: string;
        ui_amount: number;
    }): Promise<WithdrawalDTO> {
        try {
            const { data } = await apiClient.post<{ data: WithdrawalDTO }>('/users/me/withdraw', {
                destination: input.destination,
                uiAmount: input.ui_amount,
            });
            if (!data?.data) throw new Error('Withdrawal response was missing');
            return data.data;
        } catch (err: unknown) {
            const response = isAxiosError<{ message?: string; error?: { code?: string } }>(err)
                ? err.response
                : undefined;
            const raw = response?.data?.message ?? (err instanceof Error ? err.message : '');
            if (!response || response.status === 408 || response.status >= 500) {
                throw new WithdrawError(
                    'UNCONFIRMED',
                    raw,
                    'We couldn’t confirm the outcome. Check Portfolio History before withdrawing again.',
                );
            }
            throw this.classify(
                response.status === 401
                    ? 'NOT_AUTHORIZED'
                    : (response.data?.error?.code ?? 'UNKNOWN'),
                raw,
            );
        }
    }

    private classify(code: string, raw: string): WithdrawError {
        switch (code) {
            case 'USER_NO_WALLET':
                return new WithdrawError(
                    'USER_NO_WALLET',
                    raw,
                    'Your custodial wallet is not set up yet. Refresh and try again.',
                );
            case 'INVALID_DESTINATION':
                return new WithdrawError(
                    'INVALID_DESTINATION',
                    raw,
                    'That is not a valid Solana address.',
                );
            case 'INSUFFICIENT_BALANCE':
                return new WithdrawError(
                    'INSUFFICIENT_BALANCE',
                    raw,
                    'Amount exceeds your available USDC balance.',
                );
            case 'AMOUNT_TOO_SMALL':
                return new WithdrawError('AMOUNT_TOO_SMALL', raw, 'Minimum withdrawal is 1 USDC.');
            case 'AMOUNT_INVALID':
                return new WithdrawError('AMOUNT_INVALID', raw, 'Enter a positive amount.');
            case 'SELF_TRANSFER':
                return new WithdrawError(
                    'SELF_TRANSFER',
                    raw,
                    'You cannot withdraw to your own deposit address.',
                );
            case 'NO_USDC_ACCOUNT':
                return new WithdrawError(
                    'NO_USDC_ACCOUNT',
                    raw,
                    'You have no USDC balance to withdraw.',
                );
            case 'NOT_AUTHORIZED':
                return new WithdrawError('NOT_AUTHORIZED', raw, 'Please sign in to withdraw.');
            case 'RPC_FAILED':
                return new WithdrawError(
                    'RPC_FAILED',
                    raw,
                    'The withdrawal could not be prepared. Funds stayed in your balance.',
                );
            default:
                return new WithdrawError('UNKNOWN', raw, 'Something went wrong. Please try again.');
        }
    }
}

const withdraw_api = new WithdrawApi();
export default withdraw_api;
