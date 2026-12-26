import type { Request, Response } from "express";
import { z } from "zod";
import ResponseWriter from "../../services/service.response";
import { TradeError } from "../../services/service.trade-errors";
import type { TradeView } from "../../services/trade/trade.types";
import { ENV } from "../../config/config.env";
import { services } from "../../index";

const body_schema = z.object({
    side: z.enum(["BUY", "SELL"]),
    outcome: z.enum(["YES", "NO"]),
    size: z.coerce.number().int().positive().max(1_000_000),
    /** Client id for this trade. Sending it again returns the same trade. */
    requestId: z.string().min(8).max(80).optional(),
});

/**
 * Thin HTTP layer over the trade engine.
 *
 *   200  the trade is complete
 *   202  the result is not known yet. Ask again with GET .../trade/:requestId
 *   4xx / 5xx  the trade did not happen
 */
export default class TradeController {
    static async process(req: Request, res: Response) {
        if (!ENV.SERVER_TRADE_ENDPOINT_ENABLED) {
            return ResponseWriter.error(
                res,
                "TRADE_ENDPOINT_DISABLED",
                "trade endpoint is disabled. Set SERVER_TRADE_ENDPOINT_ENABLED=true",
                undefined,
                503,
            );
        }
        if (!req.user) return ResponseWriter.not_authorized(res);

        const market_id = typeof req.params.id === "string" ? req.params.id : "";
        if (!market_id) return ResponseWriter.invalid_data(res, "market id required");

        const parsed = body_schema.safeParse(req.body ?? {});
        if (!parsed.success) {
            const issue = parsed.error.issues[0]?.message ?? "invalid trade body";
            return ResponseWriter.invalid_data(res, `Invalid trade payload: ${issue}`);
        }

        try {
            const view = await services.trades.engine.execute(
                {
                    userId: req.user.id,
                    marketDbId: market_id,
                    side: parsed.data.side,
                    outcome: parsed.data.outcome,
                    sizeShares: parsed.data.size,
                    requestId: parsed.data.requestId,
                },
                ENV.SERVER_TRADE_WAIT_MS,
            );
            return TradeController.send_view(res, view);
        } catch (err) {
            if (err instanceof TradeError) {
                return ResponseWriter.error(res, err.code, err.message, undefined, err.status);
            }
            console.error("[markets/trade]", err);
            return ResponseWriter.system_error(res);
        }
    }

    /** What happened to a trade this user sent earlier. */
    static async status(req: Request, res: Response) {
        if (!req.user) return ResponseWriter.not_authorized(res);
        const request_id = typeof req.params.requestId === "string" ? req.params.requestId : "";
        try {
            const view = await services.trades.engine.get_view(req.user.id, request_id);
            if (!view) return ResponseWriter.not_found(res, "trade not found");
            return TradeController.send_view(res, view);
        } catch (err) {
            console.error("[markets/trade-status]", err);
            return ResponseWriter.system_error(res);
        }
    }

    private static send_view(res: Response, view: TradeView) {
        if (view.state === "COMPLETED") {
            return ResponseWriter.success(
                res,
                { status: "COMPLETED", ...view.result },
                "Trade executed",
            );
        }
        if (view.state === "PENDING") {
            return ResponseWriter.success(
                res,
                { status: "PENDING", requestId: view.requestId },
                "Trade is pending",
                202,
            );
        }
        return ResponseWriter.error(res, view.code, view.message, undefined, view.status);
    }
}
