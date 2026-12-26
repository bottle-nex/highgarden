import { prisma } from "@solmarket/database";
import type { Outcome } from "@solmarket/database";
import { MICRO_PER_SHARE } from "./polymarket-orders";
import { count_real, count_recorded, is_market_busy } from "./reconciler";
import type { PolymarketGateway, SolanaGateway } from "./trade.types";

/** Turns hedging off for new trades at once. Trades in progress still finish. */
export async function turn_hedging_off(market_id: string): Promise<void> {
    await prisma.market.update({ where: { id: market_id }, data: { hedgingEnabled: false } });
    await log_switch(market_id, "hedging turned off", {});
}

/**
 * Turns hedging on for one market. Refuses when old, unhedged positions are
 * still open: selling those would sell Polymarket shares we do not have.
 * Also clears a pause and records today's balances as the starting point.
 */
export async function turn_hedging_on(
    poly: PolymarketGateway,
    solana: SolanaGateway,
    market_id: string,
): Promise<void> {
    const market = await prisma.market.findUnique({
        where: { id: market_id },
        include: { polymarket: true },
    });
    if (!market?.polymarket || !market.solanaMarketPda) {
        throw new Error("market not found or not listed on Solana");
    }
    if (market.status !== "OPEN") throw new Error(`market is ${market.status}`);
    if (!poly.can_trade()) throw new Error("polymarket credentials are missing");
    if (await is_market_busy(market_id)) {
        throw new Error("market has unfinished trades or orders. Try again when they are done");
    }
    const unfinished = await prisma.hedge.count({
        where: { status: { in: ["PENDING", "HEDGING"] }, fill: { marketId: market_id } },
    });
    if (unfinished > 0) {
        throw new Error(
            `${unfinished} old hedge(s) never finished. Check them on Polymarket first`,
        );
    }

    const recorded = await count_recorded(market_id);
    const real = await count_real(poly, solana, {
        solanaMarketPda: market.solanaMarketPda,
        yesTokenId: market.polymarket.yesTokenId,
        noTokenId: market.polymarket.noTokenId,
    });
    for (const outcome of ["YES", "NO"] as const) {
        const held = outcome === "YES" ? real.yesMicro : real.noMicro;
        const owed = outcome === "YES" ? real.solanaYes : real.solanaNo;
        await assert_covered(market_id, outcome, held / MICRO_PER_SHARE, owed);
    }

    const baseline = {
        yesMicro: real.yesMicro - recorded.yesMicro,
        noMicro: real.noMicro - recorded.noMicro,
        solanaYes: real.solanaYes - recorded.solanaYes,
        solanaNo: real.solanaNo - recorded.solanaNo,
    };
    await prisma.$transaction([
        prisma.hedgeBaseline.upsert({
            where: { marketId: market_id },
            create: { marketId: market_id, ...baseline },
            update: baseline,
        }),
        prisma.exposure.updateMany({ where: { marketId: market_id }, data: { paused: false } }),
        prisma.market.update({ where: { id: market_id }, data: { hedgingEnabled: true } }),
    ]);
    await log_switch(
        market_id,
        "hedging turned on",
        Object.fromEntries(Object.entries(baseline).map(([k, v]) => [k, v.toString()])),
    );
}

/** We must hold every share users own, plus every spare share on our books. */
async function assert_covered(
    market_id: string,
    outcome: Outcome,
    held: bigint,
    owed_to_users: bigint,
): Promise<void> {
    const rows = await prisma.platformInventory.findMany({
        where: { marketId: market_id, outcome },
    });
    let spare = 0;
    for (const r of rows) {
        const free = r.shares - r.reservedShares - r.usedShares;
        spare += r.side === "BUY" ? free : -free;
    }
    const needed = owed_to_users + BigInt(spare);
    if (held >= needed) return;
    throw new Error(
        `${outcome}: we hold ${held} shares on Polymarket but need ${needed} ` +
            `(${owed_to_users} owned by users, ${spare} spare). Use a market with no open old trades`,
    );
}

async function log_switch(
    market_id: string,
    message: string,
    baseline: Record<string, string>,
): Promise<void> {
    await prisma.hedgerEvent.create({
        data: {
            level: "INFO",
            category: "hedging-switch",
            message,
            payload: { marketId: market_id, ...baseline },
        },
    });
}
