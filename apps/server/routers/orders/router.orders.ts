import { Router } from "express";
import OrdersController from "../../controllers/orders/controller.orders";
import { requireAuth } from "../../middleware/middleware.auth";
import { rate_limiters as rl } from "../../middleware/middleware.rate-limit";

const orders_router: Router = Router();

orders_router.get("/", rl.read, requireAuth, OrdersController.list);
orders_router.post("/", rl.trade, requireAuth, OrdersController.place);
orders_router.delete("/", rl.mutate, requireAuth, OrdersController.cancel_all);
orders_router.delete("/:id", rl.mutate, requireAuth, OrdersController.cancel);

export default orders_router;
