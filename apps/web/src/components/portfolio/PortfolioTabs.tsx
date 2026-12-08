'use client';
import { JSX, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { LuSearch, LuArrowUpDown } from 'react-icons/lu';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import PositionsTable from './PositionsTable';
import HistoryTable from './HistoryTable';
import { UpcomingBadge } from './UpcomingBadge';
import {
    PORTFOLIO_TABS,
    POSITION_GROUPS,
    POSITION_SORTS,
    type PortfolioTab,
    type PositionGroup,
    type PositionSort,
} from './types';

export default function PortfolioTabs(): JSX.Element {
    const [activeTab, setActiveTab] = useState<PortfolioTab>('Positions');
    const [searchQuery, setSearchQuery] = useState<string>('');
    const [positionGroup, setPositionGroup] = useState<PositionGroup>('Active');
    const [positionSort, setPositionSort] = useState<PositionSort>('Current value');

    const renderTabContent = (): JSX.Element => {
        switch (activeTab) {
            case 'Positions':
                return (
                    <PositionsTable
                        search={searchQuery}
                        group={positionGroup}
                        sort={positionSort}
                    />
                );
            case 'Open orders':
                return (
                    <div className="mt-6 py-16 px-6 text-center border border-white/8 bg-dark-base rounded-lg flex flex-col items-center gap-y-3">
                        <UpcomingBadge label="Coming Soon" />
                        <p className="text-white/85 text-sm font-medium">
                            Open orders are on the way
                        </p>
                        <p className="text-white/45 text-xs max-w-sm leading-relaxed">
                            Track and manage your pending limit orders here once they ship.
                        </p>
                    </div>
                );
            case 'History':
                return <HistoryTable search={searchQuery} />;
        }
    };

    return (
        <section className="mt-2">
            <div className="flex items-center gap-x-5 sm:gap-x-7 border-b border-white/8 overflow-x-auto">
                {PORTFOLIO_TABS.map((tab) => {
                    const isActive = tab === activeTab;
                    return (
                        <Button
                            key={tab}
                            variant="ghost"
                            onClick={() => setActiveTab(tab)}
                            className={cn(
                                'h-auto rounded-none px-0 pb-3 text-sm font-medium bg-transparent border-none shrink-0 whitespace-nowrap transition-colors',
                                isActive
                                    ? 'text-white border-b-2 border-alpha hover:bg-transparent hover:text-white'
                                    : 'text-white/45 hover:bg-transparent hover:text-white/75',
                            )}
                        >
                            {tab}
                        </Button>
                    );
                })}
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 mt-4">
                <div className="relative w-full sm:flex-1">
                    <LuSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-white/40 size-4" />
                    <Input
                        aria-label="Search markets"
                        placeholder="Search markets"
                        value={searchQuery}
                        onChange={(event) => setSearchQuery(event.target.value)}
                        className="h-10 pl-9 bg-dark-base border-white/8 rounded-lg w-full text-sm placeholder:text-white/30 focus-visible:border-white/20"
                    />
                </div>
                {activeTab === 'Positions' && (
                    <Menu.Root>
                        <Menu.Trigger
                            aria-label={`Sort positions by ${positionSort}`}
                            render={
                                <Button
                                    variant="outline"
                                    className="h-10 px-3.5 border-white/8 bg-dark-base text-xs text-white/65 hover:bg-dark-base hover:text-white rounded-lg w-full sm:w-auto justify-center gap-x-2 font-medium"
                                />
                            }
                        >
                            <LuArrowUpDown className="size-3.5" />
                            {positionSort}
                        </Menu.Trigger>
                        <Menu.Portal>
                            <Menu.Positioner align="end" sideOffset={4} className="isolate z-50">
                                <Menu.Popup className="min-w-36 rounded-lg border border-white/10 bg-dark-alpha p-1 text-xs text-white/65">
                                    <Menu.RadioGroup
                                        value={positionSort}
                                        onValueChange={setPositionSort}
                                    >
                                        {POSITION_SORTS.map((sort) => (
                                            <Menu.RadioItem
                                                key={sort}
                                                value={sort}
                                                closeOnClick
                                                className="cursor-pointer rounded-md px-3 py-2 outline-none data-checked:font-semibold data-checked:text-white data-highlighted:bg-white/8 data-highlighted:text-white"
                                            >
                                                {sort}
                                            </Menu.RadioItem>
                                        ))}
                                    </Menu.RadioGroup>
                                </Menu.Popup>
                            </Menu.Positioner>
                        </Menu.Portal>
                    </Menu.Root>
                )}
            </div>

            {activeTab === 'Positions' && (
                <div role="group" aria-label="Position status" className="mt-4 flex gap-x-2">
                    {POSITION_GROUPS.map((group) => (
                        <Button
                            key={group}
                            variant="ghost"
                            aria-pressed={positionGroup === group}
                            onClick={() => setPositionGroup(group)}
                            className={cn(
                                'h-8 rounded-lg px-3 text-xs font-medium',
                                positionGroup === group
                                    ? 'bg-white/8 text-white'
                                    : 'text-white/45 hover:text-white/75',
                            )}
                        >
                            {group}
                        </Button>
                    ))}
                </div>
            )}

            {renderTabContent()}
        </section>
    );
}
