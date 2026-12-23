'use client';
import { usePortfolioSync } from '@/hooks/usePortfolioSync';
import { useOrdersSync } from '@/hooks/useOrdersSync';

export default function PortfolioBootstrap(): null {
    usePortfolioSync();
    useOrdersSync();
    return null;
}
