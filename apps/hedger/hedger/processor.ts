import type { Job } from "bullmq";
import type { Side, Outcome } from "@solmarket/database";
import { logger_for } from "../log/log";
import { RetryableError } from "../errors";
import type { HedgeJobData, HedgeJobResult } from "./types";
import User from "../db/user";
import Market from "../db/market";
import Fill from "../db/fill";
import Exposure from "../db/exposure";

/**
 * Turns one queued Solana event into a saved `Fill`. Usually the server has
 * saved it already and this changes nothing. When the server stopped between
 * Solana and our database, this is the safety net.
 *
 * It must never place an order. See {@link Hedger}.
 */
export default class FillRecorder {
    private readonly log = logger_for("processor");

    public async handle(job: Job<HedgeJobData>): Promise<HedgeJobResult> {
        const { event, signature } = job.data;
        const user = await User.find_by_custodial_pubkey(event.user);
        if (!user) throw new RetryableError(`no User row with custodialPublicKey=${event.user}`);
        const market = await Market.find_by_pda(event.market);
        if (!market) throw new RetryableError(`no Market row with solanaMarketPda=${event.market}`);

        const fill = await Fill.insert_idempotent({
            nonceHex: event.nonceHex,
            txSignature: signature,
            userId: user.id,
            marketId: market.id,
            side: this.side_from(event.side),
            outcome: this.outcome_from(event.outcome),
            priceCents: event.price,
            sizeShares: Number(event.size),
        });
        await Exposure.refresh(market.id);
        this.log.info(
            { jobId: job.id, fillId: fill.row.id, created: fill.created },
            "fill recorded",
        );
        return { fillId: fill.row.id, created: fill.created };
    }

    private side_from(raw: number): Side {
        return raw === 0 ? "BUY" : "SELL";
    }

    private outcome_from(raw: number): Outcome {
        return raw === 0 ? "YES" : "NO";
    }
}
