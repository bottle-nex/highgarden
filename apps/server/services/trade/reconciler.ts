import { prisma } from "@solmarket/database";
import type { Outcome } from "@solmarket/database";
import { ENV } from "../../config/config.env";
import { pause_market } from "./hedger-events";
import type { PolymarketGateway, SolanaGateway } from "./trade.types";

export const OPEN_STAGES = [
    "CREATED",
    "RESERVED",
    "ORDERING",
    "HEDGED",
    "SUBMITTING",
    "NEEDS_REVIEW",
] as const;

export interface ShareCounts {
    yesMicro: bigint;
    noMicro: bigint;
    solanaYes: bigint;
    solanaNo: bigint;
}

type Compared = "MATCH" | "MISMATCH" | "BUSY";

/** True while any trade or order on this market has no final result. */
export async function is_market_busy(market_id: string): Promise<boolean> {
    const [trades, orders] = await Promise.all([
        prisma.trade.count({ where: { marketId: market_id, stage: { in: [...OPEN_STAGES] } } }),
        prisma.polymarketOrder.count({ where: { marketId: market_id, status: "OPEN" } }),
    ]);
    return trades + orders > 0;
}

/** Share counts according to our own records, from the first trade on. */
export async function count_recorded(market_id: string): Promise<ShareCounts> {
    const [orders, fills] = await Promise.all([
        prisma.polymarketOrder.groupBy({
            by: ["side", "outcome"],
            where: { marketId: market_id, status: "SETTLED" },
            _sum: { filledMicro: true },
        }),
        prisma.fill.groupBy({
            by: ["side", "outcome"],
            where: { marketId: market_id },
            _sum: { size: true },
        }),
    ]);
    const micro = (outcome: Outcome) =>
        orders
            .filter((o) => o.outcome === outcome)
            .reduce((n, o) => n + signed(o.side, o._sum.filledMicro ?? 0n), 0n);
    const shares = (outcome: Outcome) =>
        fills
            .filter((f) => f.outcome === outcome)
            .reduce((n, f) => n + signed(f.side, BigInt(f._sum.size ?? 0)), 0n);
    return {
        yesMicro: micro("YES"),
        noMicro: micro("NO"),
        solanaYes: shares("YES"),
        solanaNo: shares("NO"),
    };
}

/** Share counts according to Polymarket and Solana themselves. */
export async function count_real(
    poly: PolymarketGateway,
    solana: SolanaGateway,
    market: { solanaMarketPda: string; yesTokenId: string; noTokenId: string },
): Promise<ShareCounts> {
    const [yes, no, totals] = await Promise.all([
        poly.get_share_balance_micro(market.yesTokenId),
        poly.get_share_balance_micro(market.noTokenId),
        solana.get_market_totals(market.solanaMarketPda),
    ]);
    return { yesMicro: yes, noMicro: no, solanaYes: totals.yes, solanaNo: totals.no };
}

/**
 * Compares our records with Polymarket and Solana and pauses a market when
 * they differ. A difference must show up twice in a row, because balances can
 * be a few seconds behind right after a trade.
 */
export default class Reconciler {
    private readonly poly: PolymarketGateway;
    private readonly solana: SolanaGateway;
    private readonly suspects = new Set<string>();

    constructor(poly: PolymarketGateway, solana: SolanaGateway) {
        this.poly = poly;
        this.solana = solana;
    }

    public async run_once(): Promise<void> {
        const markets = await prisma.market.findMany({
            where: {
                hedgeBaseline: { isNot: null },
                status: { in: ["OPEN", "PAUSED"] },
                NOT: { exposure: { paused: true } },
            },
            select: { id: true },
        });
        for (const market of markets) {
            try {
                await this.check_market(market.id);
            } catch (err) {
                console.error(`[reconciler] could not check market ${market.id}`, err);
            }
        }
    }

    public async check_market(market_id: string): Promise<Compared> {
        const { result, detail } = await this.compare(market_id);
        if (result === "MATCH") this.suspects.delete(market_id);
        if (result !== "MISMATCH") return result;
        if (!this.suspects.has(market_id)) {
            this.suspects.add(market_id);
            return result;
        }
        this.suspects.delete(market_id);
        await pause_market(market_id, "reconcile", "records do not match real balances", detail);
        return result;
    }

    private async compare(
        market_id: string,
    ): Promise<{ result: Compared; detail: Record<string, string> }> {
        const market = await prisma.market.findUniqueOrThrow({
            where: { id: market_id },
            include: { polymarket: true, hedgeBaseline: true },
        });
        const base = market.hedgeBaseline;
        if (!base || !market.polymarket || !market.solanaMarketPda) {
            throw new Error(`market ${market_id} has no hedge baseline`);
        }
        if (await is_market_busy(market_id)) return { result: "BUSY", detail: {} };
        const before = await count_recorded(market_id);
        const real = await count_real(this.poly, this.solana, {
            solanaMarketPda: market.solanaMarketPda,
            yesTokenId: market.polymarket.yesTokenId,
            noTokenId: market.polymarket.noTokenId,
        });
        const after = await count_recorded(market_id);
        // Something traded while we were reading. The numbers are not
        // comparable, so look again next time.
        if ((await is_market_busy(market_id)) || !same_counts(before, after)) {
            return { result: "BUSY", detail: {} };
        }

        const detail: Record<string, string> = {};
        const tolerance = BigInt(ENV.SERVER_RECONCILE_TOLERANCE_MICRO);
        for (const key of ["yesMicro", "noMicro", "solanaYes", "solanaNo"] as const) {
            const expected = base[key] + after[key];
            const gap = real[key] > expected ? real[key] - expected : expected - real[key];
            const allowed = key === "yesMicro" || key === "noMicro" ? tolerance : 0n;
            if (gap > allowed) detail[key] = `expected ${expected}, real ${real[key]}`;
        }
        return { result: Object.keys(detail).length > 0 ? "MISMATCH" : "MATCH", detail };
    }
}

function signed(side: "BUY" | "SELL", amount: bigint): bigint {
    return side === "BUY" ? amount : -amount;
}

function same_counts(a: ShareCounts, b: ShareCounts): boolean {
    return (Object.keys(a) as (keyof ShareCounts)[]).every((key) => a[key] === b[key]);
}
