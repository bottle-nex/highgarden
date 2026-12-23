import type { Request, Response } from "express";
import { z } from "zod";
import { LimitOrderError } from "../../services/service.limit-orders";
import ResponseWriter from "../../services/service.response";
import { TradeError } from "../../services/service.trade-errors";
import { services } from "../../index";

const place_schema = z.object({
    marketId: z.string().min(1),
    side: z.enum(["BUY", "SELL"]),
    outcome: z.enum(["YES", "NO"]),
    priceCents: z.number(),
    size: z.number(),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
    requestId: z.string().min(8).max(80),
});

export default class OrdersController {
    static async place(req: Request, res: Response) {
        if (!req.user) return ResponseWriter.not_authorized(res);
        const parsed = place_schema.safeParse(req.body ?? {});
        if (!parsed.success) {
            const issue = parsed.error.issues[0];
            return ResponseWriter.invalid_data(
                res,
                `Invalid order: ${issue?.path.join(".")} ${issue?.message}`,
            );
        }
        const { expiresAt, ...body } = parsed.data;
        try {
            const order = await services.limit_orders.place({
                ...body,
                userId: req.user.id,
                expiresAt: expiresAt ? new Date(expiresAt) : null,
            });
            return ResponseWriter.success(res, order, "Order placed");
        } catch (err) {
            return OrdersController.fail(res, "place", err);
        }
    }

    static async list(req: Request, res: Response) {
        if (!req.user) return ResponseWriter.not_authorized(res);
        try {
            return ResponseWriter.success(res, await services.limit_orders.list(req.user.id), "OK");
        } catch (err) {
            return OrdersController.fail(res, "list", err);
        }
    }

    static async cancel(req: Request, res: Response) {
        if (!req.user) return ResponseWriter.not_authorized(res);
        const order_id = typeof req.params.id === "string" ? req.params.id : "";
        try {
            const order = await services.limit_orders.cancel(req.user.id, order_id);
            return ResponseWriter.success(res, order, order.message);
        } catch (err) {
            return OrdersController.fail(res, "cancel", err);
        }
    }

    static async cancel_all(req: Request, res: Response) {
        if (!req.user) return ResponseWriter.not_authorized(res);
        try {
            const orders = await services.limit_orders.cancel_all(req.user.id);
            return ResponseWriter.success(res, orders, "OK");
        } catch (err) {
            return OrdersController.fail(res, "cancel-all", err);
        }
    }

    private static fail(res: Response, action: string, err: unknown) {
        if (err instanceof LimitOrderError || err instanceof TradeError) {
            return ResponseWriter.error(res, err.code, err.message, undefined, err.status);
        }
        console.error(`[orders/${action}]`, err);
        return ResponseWriter.system_error(res);
    }
}
