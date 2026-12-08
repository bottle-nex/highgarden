'use client';
import { usePortfolioSync } from '@/hooks/usePortfolioSync';
import { useWithdrawalHistorySync } from '@/hooks/useWithdrawalHistorySync';

export default function PortfolioBootstrap(): null {
    usePortfolioSync();
    useWithdrawalHistorySync();
    return null;
}
