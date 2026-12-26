import { sleep } from "bun";
import { prisma } from "@solmarket/database";
import { ENV } from "../../config/config.env";
import { pause_market } from "./hedger-events";
import type Reconciler from "./reconciler";
import type SpareSeller from "./spare-seller";
import type TradeEngine from "./trade.engine";

/** Leave young trades alone: their own request is still working on them. */
const IDLE_BEFORE_PICKUP_MS = 15_000;
/** A trade unclear for this long stops its market until it is solved. */
const STUCK_AFTER_MS = 10 * 60_000;
/** A call that never answers must not stop a job forever. */
const JOB_LIMIT_MS = 5 * 60_000;

async function fail_after(ms: number): Promise<never> {
    await sleep(ms);
    throw new Error(`no answer after ${ms / 1000}s`);
}

/** Background jobs: finish interrupted trades, compare records, sell spares. */
export default class TradeWorker {
    private readonly engine: TradeEngine;
    private readonly reconciler: Reconciler;
    private readonly seller: SpareSeller;
    private readonly now: () => number;
    private timers: ReturnType<typeof setInterval>[] = [];

    constructor(
        engine: TradeEngine,
        reconciler: Reconciler,
        seller: SpareSeller,
        now: () => number = Date.now,
    ) {
        this.engine = engine;
        this.reconciler = reconciler;
        this.seller = seller;
        this.now = now;
    }

    public start(): void {
        if (this.timers.length > 0) return;
        this.every(ENV.SERVER_TRADE_RECOVERY_INTERVAL_MS, "recovery", () => this.recover());
        this.every(ENV.SERVER_RECONCILE_INTERVAL_MS, "reconcile", () => this.reconciler.run_once());
        if (!ENV.SERVER_HEDGING_ENABLED) return;
        this.every(ENV.SERVER_SPARE_SALE_INTERVAL_MS, "spare sale", () =>
            this.seller.sell_old_spares(),
        );
    }

    public stop(): void {
        for (const timer of this.timers) clearInterval(timer);
        this.timers = [];
    }

    /** Moves every interrupted trade and sale forward once. */
    public async recover(): Promise<void> {
        const waiting = await prisma.trade.findMany({
            where: {
                stage: { in: ["CREATED", "RESERVED", "ORDERING", "HEDGED", "SUBMITTING"] },
                updatedAt: { lt: new Date(this.now() - IDLE_BEFORE_PICKUP_MS) },
            },
            orderBy: { updatedAt: "asc" },
        });
        for (const trade of waiting) {
            try {
                const view = await this.engine.resume(trade.id);
                if (view.state === "PENDING") await this.flag_if_stuck(trade);
            } catch (err) {
                console.error(`[trade-worker] could not resume ${trade.id}`, err);
            }
        }
        await this.seller.finish_open_sales();
    }

    private async flag_if_stuck(trade: {
        id: string;
        marketId: string;
        stage: string;
        createdAt: Date;
    }): Promise<void> {
        if (this.now() - trade.createdAt.getTime() < STUCK_AFTER_MS) return;
        const exposure = await prisma.exposure.findUnique({ where: { marketId: trade.marketId } });
        if (exposure?.paused) return;
        await pause_market(
            trade.marketId,
            "trade-stuck",
            `trade ${trade.id} has been at ${trade.stage} for over 10 minutes`,
            { tradeId: trade.id },
        );
    }

    /** Runs a job on a timer, never twice at the same time. */
    private every(interval_ms: number, name: string, job: () => Promise<void>): void {
        let is_running = false;
        const tick = async () => {
            if (is_running) return;
            is_running = true;
            try {
                await Promise.race([job(), fail_after(JOB_LIMIT_MS)]);
            } catch (err) {
                console.error(`[trade-worker] ${name} failed`, err);
            } finally {
                is_running = false;
            }
        };
        this.timers.push(setInterval(() => void tick(), interval_ms));
    }
}
