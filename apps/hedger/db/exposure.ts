import { prisma } from "@solmarket/database";

export default class Exposure {
    /**
     * Recalculates `unhedgedUsd` for one market from its saved trades: every
     * share users hold that no Polymarket share covers, at the last price.
     * Positive = we owe shares to users, negative = we hold too many.
     *
     * Counting from scratch each time means a repeated job, a failed hedge or
     * a restart can never leave a wrong number behind.
     *
     * A hedged trade counts as covered as soon as the trade itself says so.
     * Its `Hedge` row can arrive a moment after the Solana event does.
     */
    static async refresh(market_id: string): Promise<void> {
        const hedged = await prisma.trade.findMany({
            where: { marketId: market_id, hedged: true },
            select: { nonce: true },
        });
        const hedged_nonces = new Set(hedged.map((t) => t.nonce));
        const rows = await prisma.fill.findMany({
            where: { marketId: market_id },
            select: {
                side: true,
                outcome: true,
                price: true,
                size: true,
                nonce: true,
                hedge: { select: { filledSize: true } },
            },
            orderBy: { createdAt: "asc" },
        });
        const value = unhedged_usd(
            rows.map((row) => ({
                ...row,
                coveredShares: hedged_nonces.has(row.nonce ?? "")
                    ? row.size
                    : (row.hedge?.filledSize ?? 0),
            })),
        );
        await prisma.exposure.upsert({
            where: { marketId: market_id },
            create: { marketId: market_id, unhedgedUsd: value },
            update: { unhedgedUsd: value },
        });
    }

    /** Every market with a risk row. Used to refresh them all at boot. */
    static async list_all(): Promise<{ marketId: string }[]> {
        return prisma.exposure.findMany({ select: { marketId: true } });
    }
}

export interface ExposureFill {
    side: "BUY" | "SELL";
    outcome: "YES" | "NO";
    price: number;
    size: number;
    coveredShares: number;
}

/** `fills` must be oldest first, so the last price wins. */
export function unhedged_usd(fills: ExposureFill[]): number {
    const open = { YES: { shares: 0, price: 0 }, NO: { shares: 0, price: 0 } };
    for (const fill of fills) {
        const uncovered = fill.size - fill.coveredShares;
        open[fill.outcome].shares += fill.side === "BUY" ? uncovered : -uncovered;
        open[fill.outcome].price = fill.price;
    }
    return Math.round((open.YES.shares * open.YES.price + open.NO.shares * open.NO.price) / 100);
}
