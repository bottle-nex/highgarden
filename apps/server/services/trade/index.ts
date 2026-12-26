import ServerPolymarketClientFactory from "../service.polymarket-client";
import PreTradeValidator from "../service.pre-trade-validator";
import Reconciler from "./reconciler";
import LiveSolanaGateway from "./solana.gateway";
import SpareSeller from "./spare-seller";
import TradeEngine from "./trade.engine";
import TradeWorker from "./trade.worker";
import type { PolymarketGateway, SolanaGateway } from "./trade.types";

export interface TradeServices {
    poly: PolymarketGateway;
    solana: SolanaGateway;
    engine: TradeEngine;
    reconciler: Reconciler;
    worker: TradeWorker;
}

export function build_trade_services(): TradeServices {
    const poly = ServerPolymarketClientFactory.get();
    const solana = new LiveSolanaGateway();
    const engine = new TradeEngine({ poly, solana, preflight: new PreTradeValidator() });
    const reconciler = new Reconciler(poly, solana);
    const worker = new TradeWorker(engine, reconciler, new SpareSeller(poly));
    return { poly, solana, engine, reconciler, worker };
}
