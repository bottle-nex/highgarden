'use client';
import { JSX, useMemo } from 'react';
import {
    selectAllPositions,
    selectPositionsLoading,
    usePositionsStore,
} from '@/store/portfolio/usePositionsStore';
import { localize_market_title } from '@/utils/localize-et';
import PositionRow from './PositionRow';
import EmptyTabState from './EmptyTabState';
import type { PositionGroup, PositionSort } from './types';

const COLUMN_HEADERS: { label: string; align: 'left' | 'right' }[] = [
    { label: 'Market', align: 'left' },
    { label: 'Avg → Now', align: 'right' },
    { label: 'Traded', align: 'right' },
    { label: 'To win', align: 'right' },
    { label: 'Value', align: 'right' },
];

interface Props {
    search: string;
    group: PositionGroup;
    sort: PositionSort;
}

export default function PositionsTable({ search, group, sort }: Props): JSX.Element {
    const positions = usePositionsStore(selectAllPositions);
    const loading = usePositionsStore(selectPositionsLoading);
    const error = usePositionsStore((state) => state.error);

    const { groupCount, visiblePositions } = useMemo(() => {
        const query = search.trim().toLowerCase();
        const grouped = positions.filter((position) =>
            group === 'Active'
                ? position.status === 'OPEN'
                : position.status === 'WON' || position.status === 'LOST',
        );
        const visible = grouped
            .map((position) => ({
                position,
                title: localize_market_title(position.marketName),
                profitCents: Math.round((position.valueUsd - position.tradedUsd) * 100),
            }))
            .filter(
                ({ position, title }) =>
                    title.toLowerCase().includes(query) ||
                    position.marketName.toLowerCase().includes(query),
            );

        // Newest and ties use the latest-fill-first order from the positions endpoint.
        switch (sort) {
            case 'Current value':
                visible.sort((a, b) => b.position.valueUsd - a.position.valueUsd);
                break;
            case 'Profit/loss':
                visible.sort((a, b) => b.profitCents - a.profitCents);
                break;
            case 'Name':
                visible.sort((a, b) => a.title.localeCompare(b.title));
                break;
        }

        return { groupCount: grouped.length, visiblePositions: visible };
    }, [positions, search, group, sort]);

    if (loading && positions.length === 0) {
        return (
            <div className="mt-6 py-16 text-center text-white/40 text-sm border border-white/8 bg-dark-base rounded-lg">
                Loading positions…
            </div>
        );
    }

    if (error && positions.length === 0) {
        return (
            <div
                role="alert"
                className="mt-6 py-16 text-center text-rose-400/80 text-sm border border-white/8 bg-dark-base rounded-lg"
            >
                Could not load positions
            </div>
        );
    }

    if (groupCount === 0) {
        return <EmptyTabState label={`${group} positions`} />;
    }

    if (visiblePositions.length === 0) {
        return <EmptyTabState label="Positions" message="No positions match your search" />;
    }

    return (
        <div className="mt-5">
            <div className="hidden md:grid grid-cols-[3fr_1fr_1fr_1fr_1fr_120px] gap-x-4 px-3 pb-3 text-[10px] font-medium text-white/40 uppercase tracking-[0.14em] border-b border-white/8">
                {COLUMN_HEADERS.map((header) => (
                    <div
                        key={header.label}
                        className={
                            header.align === 'right'
                                ? 'flex items-center justify-end'
                                : 'flex items-center'
                        }
                    >
                        {header.label}
                    </div>
                ))}
                <div />
            </div>
            {visiblePositions.map(({ position }) => (
                <PositionRow key={`${position.marketId}-${position.outcome}`} position={position} />
            ))}
        </div>
    );
}
