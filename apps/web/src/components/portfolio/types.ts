export type PortfolioTab = 'Positions' | 'Open orders' | 'History';
export type ProfitTimeRange = '1D' | '1W' | '1M' | 'ALL';

export const POSITION_GROUPS = ['Active', 'Settled'] as const;
export type PositionGroup = (typeof POSITION_GROUPS)[number];

export const POSITION_SORTS = ['Current value', 'Profit/loss', 'Newest', 'Name'] as const;
export type PositionSort = (typeof POSITION_SORTS)[number];

export const PORTFOLIO_TABS: readonly PortfolioTab[] = ['Positions', 'Open orders', 'History'];
export const PROFIT_TIME_RANGES: readonly ProfitTimeRange[] = ['1D', '1W', '1M', 'ALL'];
