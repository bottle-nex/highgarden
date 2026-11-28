import type { Request, Response } from "express";
import { prisma } from "@solmarket/database";
import {
    ListingStatus,
    Outcome,
    type OrderBookSnapshotDTO,
    type OrderBookStatus,
} from "@solmarket/types";
import SpreadService from "../../services/service.spread";
import { services, socket_server } from "../../index";
import ResponseWriter from "../../services/service.response";
import { fetch_polymarket_fallback } from "../../polymarket/orderbook";

const DEFAULT_DEPTH = 10;
const MAX_DEPTH = 50;

export default class GetOrderBookController {
    static async process(req: Request, res: Response) {
        const id = typeof req.params.id === "string" ? req.params.id : "";
        if (!id) {
            return ResponseWriter.invalid_data(res, "id required");
        }

        const outcome_param = String(req.query.outcome ?? "").toUpperCase();
        if (outcome_param !== Outcome.YES && outcome_param !== Outcome.NO) {
            return ResponseWriter.invalid_data(res, "outcome must be YES or NO");
        }
        const outcome = outcome_param as Outcome;

        const depth_param = Number(req.query.depth ?? DEFAULT_DEPTH);
        const depth = Number.isFinite(depth_param)
            ? Math.min(MAX_DEPTH, Math.max(1, Math.floor(depth_param)))
            : DEFAULT_DEPTH;

        try {
            const listing = await prisma.listing.findUnique({
                where: { marketId: id },
                include: { market: { include: { polymarket: true } } },
            });

            if (
                !listing ||
                listing.status !== ListingStatus.APPROVED ||
                !listing.market ||
                !listing.market.polymarket
            ) {
                return ResponseWriter.not_found(res, "market not found");
            }

            const p = listing.market.polymarket;
            const token_id = outcome === Outcome.YES ? p.yesTokenId : p.noTokenId;

            // Self-heal: ensure mirror is following this token. Uses TTL-based
            // lifecycle separate from the WS ref counter — no phantom refs.
            socket_server.subscriber.touch_http(token_id);

            const tracked = services.book_cache.has_token(token_id);
            const depth_view = services.book_cache.get_depth(token_id, depth);
            const top = services.book_cache.getTopOfBook(token_id);

            let status: OrderBookStatus;
            let raw_bids = depth_view?.bids ?? [];
            let raw_asks = depth_view?.asks ?? [];
            let raw_best_bid = top?.bestBid ?? null;
            let raw_best_ask = top?.bestAsk ?? null;
            let raw_mid = top?.midPrice ?? null;
            let updated_at = top?.updatedAt ?? Date.now();

            if (!tracked) {
                status = "NOT_TRACKED";
                // Mirror subscribe is handled above by touch_http. Here we just
                // refresh the token→market index used for cross-pipeline log
                // correlation; idempotent and safe to call on every miss.
                void services.token_index
                    .write([
                        {
                            token_id: p.yesTokenId,
                            entry: {
                                marketId: listing.market.id,
                                marketName: listing.market.name,
                                outcome: "YES",
                            },
                        },
                        {
                            token_id: p.noTokenId,
                            entry: {
                                marketId: listing.market.id,
                                marketName: listing.market.name,
                                outcome: "NO",
                            },
                        },
                    ])
                    .catch(() => {});
            } else if (raw_bids.length === 0 && raw_asks.length === 0) {
                status = "TRACKED_EMPTY";
            } else {
                status = "TRACKED";
            }

            // Cold-start fallback: when the mirror hasn't started streaming
            // for this token yet (NOT_TRACKED) or has but Polymarket's first
            // book event hasn't arrived (TRACKED_EMPTY), reach directly into
            // Polymarket's CLOB so the client doesn't sit on an empty frame
            // for several seconds. The mirror will warm up via touch_http
            // above and subsequent polls will read from the live cache.
            if (raw_bids.length === 0 && raw_asks.length === 0) {
                const fresh = await fetch_polymarket_fallback(token_id);
                if (fresh && (fresh.bids.length > 0 || fresh.asks.length > 0)) {
                    raw_bids = fresh.bids.slice(0, depth);
                    raw_asks = fresh.asks.slice(0, depth);
                    raw_best_bid = raw_bids[0]?.price ?? null;
                    raw_best_ask = raw_asks[0]?.price ?? null;
                    raw_mid =
                        raw_best_bid !== null && raw_best_ask !== null
                            ? (raw_best_bid + raw_best_ask) / 2
                            : null;
                    updated_at = Date.now();
                    status = "TRACKED";
                }
            }

            const shifted_bids = SpreadService.shift_numeric_levels(raw_bids, "BID");
            const shifted_asks = SpreadService.shift_numeric_levels(raw_asks, "ASK");
            const best_bid = SpreadService.shift_top(raw_best_bid, "BID");
            const best_ask = SpreadService.shift_top(raw_best_ask, "ASK");
            const mid_price =
                best_bid !== null && best_ask !== null
                    ? +((best_bid + best_ask) / 2).toFixed(4)
                    : raw_mid;

            const dto: OrderBookSnapshotDTO = {
                marketId: id,
                outcome,
                tokenId: token_id,
                status,
                bids: shifted_bids,
                asks: shifted_asks,
                bestBid: best_bid,
                bestAsk: best_ask,
                midPrice: mid_price,
                updatedAt: updated_at,
            };

            return ResponseWriter.success(res, dto, "OrderBook");
        } catch (err) {
            console.error("[markets/get-orderbook]", err);
            return ResponseWriter.system_error(res);
        }
    }
}
