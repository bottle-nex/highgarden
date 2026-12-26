import { Queue, Worker } from "bullmq";

import { ENV } from "../envs/env";
import { logger_for } from "../log/log";
import { make_redis_options } from "../redis";
import Exposure from "../db/exposure";
import type { OrderFilledEvent } from "../ingest/decoder";
import FillRecorder from "./processor";
import type { HedgeJobData, HedgeJobResult } from "./types";

const QUEUE_NAME = "hedge-orders-v2";
const JOB_NAME = "hedge";

/** Job-completion / failure cleanup. Kept as constants — not env knobs — because tuning these doesn't change between environments. */
const COMPLETE_AGE_SEC = 86_400;
const COMPLETE_COUNT = 1_000;
const FAIL_AGE_SEC = 30 * 86_400;
const FAIL_COUNT = 5_000;

/**
 * Records every Solana trade the ingester sees and keeps the open risk per
 * market up to date.
 *
 * It never places Polymarket orders. The server (apps/server/services/trade)
 * is the only owner of hedging, so one trade can never be hedged twice. The
 * class and queue keep their old names so jobs already waiting in Redis are
 * still handled, now safely.
 */
export default class Hedger {
    private readonly log = logger_for("hedger");
    private readonly processor = new FillRecorder();
    private readonly queue: Queue<HedgeJobData>;
    private worker: Worker<HedgeJobData, HedgeJobResult> | null = null;
    private closing = false;

    constructor() {
        this.queue = new Queue<HedgeJobData>(QUEUE_NAME, {
            connection: make_redis_options(),
            defaultJobOptions: {
                attempts: ENV.HEDGER_JOB_ATTEMPTS,
                backoff: { type: "exponential", delay: ENV.HEDGER_JOB_BACKOFF_DELAY_MS },
                removeOnComplete: { age: COMPLETE_AGE_SEC, count: COMPLETE_COUNT },
                removeOnFail: { age: FAIL_AGE_SEC, count: FAIL_COUNT },
            },
        });
    }

    // ──────────────── Lifecycle ────────────────

    /** Refreshes the risk numbers, then starts recording trades. */
    public async start(): Promise<void> {
        this.closing = false;
        try {
            await this.refresh_all_exposure();
        } catch (err) {
            this.log.error({ err }, "could not refresh exposure at boot (continuing)");
        }
        this.attach_worker();
        this.log.info("hedger up");
    }

    /**
     * Tears down the worker, then the queue. Force-close the worker so
     * in-flight jobs don't block on a Redis socket that's already being torn
     * down. Recording a trade is safe to run twice, so the queue simply
     * runs an interrupted job again.
     */
    public async stop(): Promise<void> {
        this.closing = true;
        await this.worker?.close(true);
        await this.queue.close();
    }

    // ──────────────── Producer (called by FillIngester.on_fill) ────────────────

    /**
     * Enqueues a job for one observed `OrderFilled` event. The
     * BullMQ job id is set to the hex nonce — Solana guarantees nonces
     * are unique per fill, so this gives us free dedupe across the
     * listener, poller, recovery, and reconciler all routing through
     * here. The first writer wins; subsequent calls observe `existing`
     * and return without enqueueing.
     *
     * Source is recorded on the payload purely for ops triage.
     */
    public async on_fill(
        event: OrderFilledEvent,
        ctx: { signature: string; slot: bigint; source: "live" | "poller" | "recovery" },
    ): Promise<void> {
        const job_id = event.nonce.toString("hex");
        const existing = await this.queue.getJob(job_id);
        if (existing) {
            this.log.debug({ job_id, source: ctx.source }, "duplicate, skipping");
            return;
        }
        await this.queue.add(JOB_NAME, this.build_payload(event, ctx), { jobId: job_id });
        this.log.info(
            { job_id, market: event.market.toBase58(), source: ctx.source },
            "enqueued fill job",
        );
    }

    private build_payload(
        event: OrderFilledEvent,
        ctx: { signature: string; slot: bigint; source: "live" | "poller" | "recovery" },
    ): HedgeJobData {
        return {
            event: {
                user: event.user.toBase58(),
                market: event.market.toBase58(),
                polymarketMarketId: event.polymarketMarketId,
                side: event.side,
                outcome: event.outcome,
                size: event.size.toString(),
                price: event.price,
                nonceHex: event.nonce.toString("hex"),
            },
            source: ctx.source,
            signature: ctx.signature,
            slot: Number(ctx.slot),
            enqueuedAt: Date.now(),
        };
    }

    // ──────────────── Worker ────────────────

    private attach_worker(): void {
        this.worker = new Worker<HedgeJobData, HedgeJobResult>(
            QUEUE_NAME,
            (job) => this.processor.handle(job),
            {
                connection: make_redis_options(),
                concurrency: ENV.HEDGER_WORKER_CONCURRENCY,
                limiter: {
                    max: ENV.HEDGER_WORKER_RATE_LIMIT_MAX,
                    duration: ENV.HEDGER_WORKER_RATE_LIMIT_MS,
                },
            },
        );

        this.worker.on("ready", () => this.log.info("fill worker ready"));
        this.worker.on("error", (err) => {
            if (this.is_shutdown_noise(err)) return;
            this.log.error({ err }, "worker error");
        });
        this.worker.on("failed", (job, err) => {
            this.log.error(
                { jobId: job?.id, attemptsMade: job?.attemptsMade, err: err.message },
                "job failed",
            );
        });
        this.worker.on("completed", (job, result) => {
            this.log.info({ jobId: job.id, result }, "job completed");
        });
    }

    /**
     * BullMQ throws `ETIMEDOUT` / `ECONNREFUSED` / `ECONNRESET` during
     * graceful close as the socket teardown races outstanding commands.
     * These aren't real errors — silence them so logs aren't noisy at
     * shutdown.
     */
    private is_shutdown_noise(err: unknown): boolean {
        if (!this.closing) return false;
        const code = (err as { code?: string })?.code;
        return code === "ETIMEDOUT" || code === "ECONNREFUSED" || code === "ECONNRESET";
    }

    // ──────────────── Risk numbers ────────────────

    /** Recalculates the open risk of every tracked market from saved trades. */
    private async refresh_all_exposure(): Promise<void> {
        for (const { marketId } of await Exposure.list_all()) {
            await Exposure.refresh(marketId);
        }
    }
}
