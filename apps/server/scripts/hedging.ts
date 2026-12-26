import { prisma } from "@solmarket/database";
import Env, { ENV } from "../config/config.env";
import { build_trade_services } from "../services/trade";
import { turn_hedging_off, turn_hedging_on } from "../services/trade/hedging-switch";

const USAGE = `
  bun run hedging status                               all switched-on markets and problems
  bun run hedging on <marketId>                        check the market, then turn hedging on
  bun run hedging off <marketId>                       turn hedging off for new trades
  bun run hedging off-all                              turn hedging off everywhere
  bun run hedging settle <tradeId> <shares> <cents>    finish a NEEDS_REVIEW trade by hand
`;

async function show_status(): Promise<void> {
    console.log(`main switch (SERVER_HEDGING_ENABLED): ${ENV.SERVER_HEDGING_ENABLED}`);
    const markets = await prisma.market.findMany({
        where: { hedgingEnabled: true },
        include: { exposure: true },
    });
    for (const m of markets) {
        console.log(`${m.exposure?.paused ? "PAUSED" : "ON    "} ${m.id} ${m.name}`);
    }
    const review = await prisma.trade.findMany({ where: { stage: "NEEDS_REVIEW" } });
    for (const t of review) console.log(`NEEDS REVIEW trade ${t.id}: ${t.failureMessage}`);
    const alerts = await prisma.hedgerEvent.findMany({
        where: { level: "ALERT" },
        orderBy: { ts: "desc" },
        take: 10,
    });
    for (const a of alerts) {
        console.log(
            `${a.ts.toISOString()} ${a.category}: ${a.message} ${JSON.stringify(a.payload)}`,
        );
    }
}

async function main(): Promise<void> {
    Env.parse_env();
    const [command, id, shares, cents] = process.argv.slice(2);
    if (command === "status") return show_status();
    if (command === "off-all") {
        const on = await prisma.market.findMany({ where: { hedgingEnabled: true } });
        for (const market of on) await turn_hedging_off(market.id);
        return console.log(`hedging is off on ${on.length} market(s)`);
    }
    if (command === "off" && id) {
        await turn_hedging_off(id);
        return console.log(`hedging is off for ${id}`);
    }
    if (command === "on" && id) {
        const { poly, solana } = build_trade_services();
        await turn_hedging_on(poly, solana, id);
        return console.log(`hedging is on for ${id}`);
    }
    if (
        command === "settle" &&
        id &&
        /^\d+(\.\d+)?$/.test(shares ?? "") &&
        /^\d+$/.test(cents ?? "")
    ) {
        const { engine } = build_trade_services();
        const micro = BigInt(Math.round(Number(shares) * 1_000_000));
        const view = await engine.settle_by_hand(id, micro, Number(cents));
        return console.log(`trade is now ${view.state}`);
    }
    console.log(USAGE);
    process.exitCode = 1;
}

try {
    await main();
} catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
} finally {
    await prisma.$disconnect();
}
