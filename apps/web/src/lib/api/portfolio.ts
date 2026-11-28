import type { FillDTO, PositionDTO, ProfitLossDTO, ProfitTimeRange } from '@solmarket/types';
import { apiClient } from '../client.axios';

class PortfolioApi {
    public async fetch_positions(): Promise<PositionDTO[]> {
        const { data } = await apiClient.get('/users/me/positions');
        return (data?.data as PositionDTO[]) ?? [];
    }

    public async fetch_fills(): Promise<FillDTO[]> {
        const { data } = await apiClient.get('/users/me/fills');
        return (data?.data as FillDTO[]) ?? [];
    }

    public async fetch_profit_loss(
        range: ProfitTimeRange,
        signal: AbortSignal,
    ): Promise<ProfitLossDTO> {
        const { data } = await apiClient.get<{ success: boolean; data?: ProfitLossDTO }>(
            '/users/me/profit-loss',
            { params: { range }, signal },
        );
        if (!data?.success || !data.data) throw new Error('Failed to load profit or loss');
        return data.data;
    }
}

const portfolio_api = new PortfolioApi();
export default portfolio_api;
