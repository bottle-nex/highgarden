import { Router } from "express";
import ListPublicMarketsController from "../../controllers/markets/controller.list-public";
import GetMarketByIdController from "../../controllers/markets/controller.get-by-id";
import GetOrderBookController from "../../controllers/markets/controller.get-orderbook";
import GetPriceHistoryController from "../../controllers/markets/controller.get-price-history";
import GetRecentTradesController from "../../controllers/markets/controller.get-recent-trades";
import GetMarketNewsController from "../../controllers/markets/controller.get-news";
import GetRecentNewsController from "../../controllers/markets/controller.get-recent-news";
import GetPolymarketCommentsController from "../../controllers/markets/controller.get-polymarket-comments";
import GetRoundAnchorController from "../../controllers/markets/controller.get-round-anchor";
import ListCommentsController from "../../controllers/comments/controller.list-comments";
import CreateCommentController from "../../controllers/comments/controller.create-comment";
import QuoteController from "../../controllers/markets/controller.quote";
import PlaceOrderController from "../../controllers/markets/controller.place-order";
import ClaimController from "../../controllers/markets/controller.claim";
import TradeController from "../../controllers/markets/controller.trade";
import { requireAuth } from "../../middleware/middleware.auth";
import { rate_limiters as rl } from "../../middleware/middleware.rate-limit";

const markets_router: Router = Router();

markets_router.get("/", rl.read, ListPublicMarketsController.process);
// Order matters: "news/recent" must come before "/:id" so it doesn't get
// captured by the dynamic param.
markets_router.get("/news/recent", rl.read, GetRecentNewsController.process);
markets_router.get("/:id", rl.read, GetMarketByIdController.process);
markets_router.get("/:id/orderbook", rl.read, GetOrderBookController.process);
markets_router.get("/:id/price-history", rl.read, GetPriceHistoryController.process);
markets_router.get("/:id/round-anchor", rl.read, GetRoundAnchorController.process);
markets_router.get("/:id/trades", rl.read, GetRecentTradesController.process);
markets_router.get("/:id/news", rl.read, GetMarketNewsController.process);
markets_router.get("/:id/polymarket-comments", rl.read, GetPolymarketCommentsController.process);
markets_router.get("/:id/comments", rl.read, ListCommentsController.process);
markets_router.post("/:id/comments", rl.mutate, requireAuth, CreateCommentController.process);
markets_router.post("/:id/quote", rl.trade, requireAuth, QuoteController.process);
markets_router.post("/:id/place-order", rl.trade, requireAuth, PlaceOrderController.process);
markets_router.post("/:id/claim", rl.mutate, requireAuth, ClaimController.process);
// One call per trade. Disabled unless SERVER_TRADE_ENDPOINT_ENABLED is "true".
markets_router.post("/:id/trade", rl.trade, requireAuth, TradeController.process);
markets_router.get("/:id/trade/:requestId", rl.read, requireAuth, TradeController.status);

export default markets_router;
