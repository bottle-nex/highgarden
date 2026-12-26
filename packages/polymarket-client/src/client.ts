import {
  ApiError,
  AssetType,
  ClobClient,
  Chain,
  OrderType,
  Side as PolySide,
  getContractConfig,
  isV2Order,
  type ApiKeyCreds,
} from "@polymarket/clob-client-v2";
import { Wallet, providers, Contract } from "ethers";
import { type LoggerLike, type PolymarketClientConfig, noop_logger } from "./config";
import { RetryableError } from "./errors";
import { compute_order_id } from "./order-id";
import type {
  BookTop,
  FindOrderInput,
  FindOrderResult,
  GammaResolution,
  MarketOrderInput,
  PreparedOrder,
  RedeemOutcome,
  SubmitOrderResult,
} from "./types";

// ──────────────── Polygon constants (CTF redemption) ────────────────

/** Polymarket / Gnosis Conditional Tokens Framework on Polygon mainnet. */
const CONDITIONAL_TOKENS_ADDRESS = "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045";

/** Bridged USDC.e — Polymarket's collateral. NOT native USDC. */
const USDC_E_ADDRESS = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";

/** For binary YES/NO markets the parent collection is the zero hash. */
const PARENT_COLLECTION_ID = "0x0000000000000000000000000000000000000000000000000000000000000000";

/** Index sets for binary CTF: 1 = YES (slot 0), 2 = NO (slot 1). Both =
 *  "redeem whichever side resolved." */
const BINARY_INDEX_SETS = [1, 2] as const;

const CTF_ABI = [
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
] as const;

/**
 * Polymarket SignatureType — EOA=0, POLY_PROXY=1, POLY_GNOSIS_SAFE=2.
 * Funder addresses managed by Polymarket's onboarding resolve to a
 * minimal-proxy meta-tx wallet (the `proxy(bytes)` contract), not a Gnosis
 * Safe — so type 1.
 */
const POLY_PROXY = 1;

interface RawGammaMarket {
  id?: string | number;
  closed?: boolean;
  archived?: boolean;
  active?: boolean;
  outcomes?: string;
  outcomePrices?: string;
  endDate?: string;
  umaEndDate?: string;
  resolvedBy?: string | null;
  conditionId?: string | null;
  negRisk?: boolean;
}

// ──────────────── PolymarketClient ────────────────

/**
 * Single facade over every Polymarket-related external surface: public REST
 * endpoints, the authenticated CLOB client, the Gamma resolution metadata,
 * and the Polygon CTF contract for redemption.
 *
 * Resource lifecycles are lazy: the CLOB client is constructed on the first
 * authenticated call, and the Polygon signer on the first `redeem_positions`
 * call. Reads (`get_top_of_book`, `get_book`, gamma) hit the public REST
 * surface directly and require no credentials.
 *
 * Orders are placed in two steps so a crash can never lose one:
 *   1. {@link prepare_market_order} signs the order and works out its id.
 *      The caller saves that id.
 *   2. {@link submit_order} sends it once.
 * When the answer is unclear, {@link find_order} asks Polymarket what
 * really happened to that id.
 */
export class PolymarketClient {
  private readonly cfg: PolymarketClientConfig;
  private readonly log: LoggerLike;
  private clob_client: ClobClient | null = null;
  private polygon_provider: providers.JsonRpcProvider | null = null;
  private polygon_signer: Wallet | null = null;
  private dry_run_cached: boolean | null = null;
  private dry_run_warned = false;

  constructor(config: PolymarketClientConfig) {
    this.cfg = config;
    this.log = config.logger ?? noop_logger;
  }

  // ──────────────── Public REST (no auth) ────────────────

  /**
   * Fetches the raw orderbook for a CLOB token id via the public REST
   * endpoint. The hot path uses {@link get_top_of_book} instead.
   */
  public async get_book(token_id: string): Promise<unknown> {
    const url = `${this.cfg.restUrl}/book?token_id=${token_id}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`polymarket book ${res.status} for token ${token_id}`);
    }
    return res.json();
  }

  /**
   * Fetches market metadata from Polymarket's Gamma API. For typed resolution
   * use {@link fetch_resolution} which post-processes this payload.
   */
  public async get_market(condition_id: string): Promise<unknown> {
    const url = `${this.cfg.gammaUrl}/markets/${condition_id}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`gamma market ${res.status} for condition ${condition_id}`);
    }
    return res.json();
  }

  // ──────────────── CLOB authenticated ────────────────

  /** True when every credential needed to trade is present. */
  public can_trade(): boolean {
    return (
      !!this.cfg.privateKey &&
      !!this.cfg.funderAddress &&
      !!this.cfg.apiKey &&
      !!this.cfg.apiSecret &&
      !!this.cfg.apiPassphrase
    );
  }

  /**
   * Returns top of book in integer-cents from Polymarket's public REST
   * `/book` endpoint. No credentials required.
   */
  public async get_top_of_book(token_id: string): Promise<BookTop> {
    const url = `${this.cfg.restUrl}/book?token_id=${token_id}`;
    let res: Response;
    try {
      res = await fetch(url);
    } catch (err) {
      throw new RetryableError(
        `polymarket book fetch failed for token ${token_id}: ${(err as Error).message}`,
        err,
      );
    }
    if (!res.ok) {
      throw new RetryableError(`polymarket book ${res.status} for token ${token_id}`);
    }
    const body = (await res.json()) as {
      bids?: { price: string; size: string }[];
      asks?: { price: string; size: string }[];
    };
    if (!Array.isArray(body?.bids) || !Array.isArray(body?.asks)) {
      throw new RetryableError(`polymarket book malformed for token ${token_id}`);
    }
    return this.shape_top({ bids: body.bids, asks: body.asks });
  }

  /**
   * Signs a fill-now-or-cancel (FAK) order and works out its id. Sends
   * nothing, so it is safe to call and then crash.
   *
   *   BUY  → amount is dollars (shares × price)
   *   SELL → amount is shares
   */
  public async prepare_market_order(input: MarketOrderInput): Promise<PreparedOrder> {
    const price = input.priceCents / 100;
    const amount =
      input.side === "BUY"
        ? Math.round(input.sizeShares * input.priceCents) / 100
        : input.sizeShares;
    const signed = await this.get_clob_client().createMarketOrder(
      {
        tokenID: input.tokenId,
        price,
        amount,
        side: input.side === "BUY" ? PolySide.BUY : PolySide.SELL,
      },
      {
        tickSize: input.tickSize as "0.1" | "0.01" | "0.001" | "0.0001",
        negRisk: input.negRisk,
      },
    );
    if (!isV2Order(signed)) {
      throw new Error("polymarket asked for an old order version that we cannot track");
    }
    const contracts = getContractConfig(Chain.POLYGON);
    const exchange = input.negRisk ? contracts.negRiskExchangeV2 : contracts.exchangeV2;
    return { orderId: compute_order_id(signed, Chain.POLYGON, exchange), signed };
  }

  /**
   * Sends a prepared order once. Never throws: every problem is either a
   * clear "no" (REJECTED) or UNKNOWN, and UNKNOWN must be checked with
   * {@link find_order}. It must never be read as "nothing happened".
   */
  public async submit_order(
    prepared: PreparedOrder,
    side: "BUY" | "SELL",
  ): Promise<SubmitOrderResult> {
    try {
      const resp = await this.get_clob_client().postOrder(prepared.signed, OrderType.FAK);
      return this.read_order_response(resp, side);
    } catch (err) {
      return this.read_order_error(err);
    }
  }

  /**
   * Asks Polymarket what happened to one order. Throws when Polymarket
   * cannot be reached, so "could not ask" never looks like "not found".
   */
  public async find_order(input: FindOrderInput): Promise<FindOrderResult> {
    const clob = this.get_clob_client();
    const after = Math.floor(input.postedAt.getTime() / 1000) - 60;
    const order = await this.get_order_or_null(input.orderId);
    const trades = await clob.getTrades({ asset_id: input.tokenId, after: String(after) });

    let filled_micro = 0n;
    let cost_micro = 0n;
    const other_order_ids = new Set<string>();
    for (const trade of trades) {
      if (trade.trader_side === "MAKER" || trade.status.toUpperCase().includes("FAILED")) continue;
      if (trade.taker_order_id.toLowerCase() !== input.orderId.toLowerCase()) {
        other_order_ids.add(trade.taker_order_id);
        continue;
      }
      filled_micro += to_micro(trade.size);
      cost_micro += to_micro(Number(trade.size) * Number(trade.price));
    }
    const fill = { filledMicro: filled_micro, avgPriceCents: avg_cents(cost_micro, filled_micro) };

    if (!order) {
      return filled_micro > 0n
        ? { state: "TRADES_ONLY", ...fill }
        : { state: "NOT_FOUND", otherOrderIds: [...other_order_ids] };
    }
    const status = order.status.toUpperCase();
    const is_open = status.includes("LIVE") || status.includes("DELAYED");
    // The order can show as matched a moment before its trades are listed.
    if (is_open || to_micro(order.size_matched) !== filled_micro) return { state: "NOT_FINAL" };
    return { state: "FINAL", ...fill };
  }

  /** Shares of one token the platform really holds, in millionths. */
  public async get_share_balance_micro(token_id: string): Promise<bigint> {
    const clob = this.get_clob_client();
    const params = { asset_type: AssetType.CONDITIONAL, token_id };
    await clob.updateBalanceAllowance(params);
    const { balance } = await clob.getBalanceAllowance(params);
    if (!/^\d+$/.test(String(balance))) throw new Error("polymarket returned no share balance");
    return BigInt(balance);
  }

  // ──────────────── Gamma resolution detection ────────────────

  /**
   * Pulls the gamma payload for one market and shapes it into a typed
   * {@link GammaResolution}. Returns null only when gamma itself returned no
   * row; a present-but-unresolved market returns a non-null resolution with
   * `closed=false`.
   *
   * Win detection is conservative: we require unanimous final prices (one
   * outcome at 1.0, the other at 0.0). Ambiguous payouts return
   * `winningOutcomeIndex=null`.
   */
  public async fetch_resolution(polymarket_market_id: string): Promise<GammaResolution | null> {
    const raw = await this.fetch_raw_gamma_market(polymarket_market_id);
    if (!raw) return null;
    return this.shape_resolution(raw);
  }

  // ──────────────── Polygon CTF redemption ────────────────

  /** True when both Polygon RPC and a private key are configured. */
  public is_redeem_configured(): boolean {
    return !!this.cfg.polygonRpcUrl && !!this.cfg.privateKey;
  }

  /**
   * Calls `redeemPositions` on the Polygon CTF contract for one resolved
   * market. Walks the gamma resolution first to learn the `conditionId` and
   * to bail with a typed reason when the market is unredeemable.
   */
  public async redeem_positions(polymarket_market_id: string): Promise<RedeemOutcome> {
    const resolution = await this.fetch_resolution(polymarket_market_id);
    if (!resolution || !resolution.closed || resolution.winningOutcomeIndex === null) {
      return { kind: "skipped_not_resolved" };
    }
    if (resolution.negRisk) {
      this.log.warn(
        { polymarket_market_id },
        "NegRisk market — redemption uses a different contract; skipping",
      );
      return { kind: "skipped_neg_risk" };
    }
    if (!resolution.conditionId) {
      this.log.warn(
        { polymarket_market_id },
        "gamma did not return conditionId for resolved market",
      );
      return { kind: "skipped_no_condition_id" };
    }
    return this.send_redeem(resolution.conditionId, polymarket_market_id);
  }

  // ──────────────── Internals: CLOB ────────────────

  /**
   * Lazily constructs the authenticated CLOB client. Throws when credentials
   * are missing; check {@link can_trade} first.
   */
  private get_clob_client(): ClobClient {
    if (!this.can_trade()) throw new Error("polymarket credentials are missing");
    if (!this.clob_client) {
      const provider = this.cfg.polygonRpcUrl
        ? new providers.JsonRpcProvider(this.cfg.polygonRpcUrl)
        : undefined;
      const wallet = new Wallet(this.cfg.privateKey!, provider);
      const creds: ApiKeyCreds = {
        key: this.cfg.apiKey!,
        secret: this.cfg.apiSecret!,
        passphrase: this.cfg.apiPassphrase!,
      };
      this.clob_client = new ClobClient({
        host: this.cfg.restUrl,
        chain: Chain.POLYGON,
        signer: wallet,
        creds,
        signatureType: POLY_PROXY,
        funderAddress: this.cfg.funderAddress,
        // Without this the library returns errors as normal values, and a
        // lost reply looks like an order that filled zero shares.
        throwOnError: true,
      });
    }
    return this.clob_client;
  }

  private async get_order_or_null(order_id: string) {
    try {
      return (await this.get_clob_client().getOrder(order_id)) || null;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * makingAmount / takingAmount are the filled part, in human units:
   *   BUY  → making = dollars, taking = shares
   *   SELL → making = shares,  taking = dollars
   */
  private read_order_response(resp: unknown, side: "BUY" | "SELL"): SubmitOrderResult {
    const r = (resp ?? {}) as {
      success?: boolean;
      errorMsg?: string;
      orderID?: string;
      status?: string;
      makingAmount?: string;
      takingAmount?: string;
    };
    if (r.success === false && r.errorMsg) return { kind: "REJECTED", reason: r.errorMsg };
    const shares = Number((side === "BUY" ? r.takingAmount : r.makingAmount) || 0);
    const dollars = Number((side === "BUY" ? r.makingAmount : r.takingAmount) || 0);
    // "delayed" and empty answers mean the fill is not known yet.
    if (r.status !== "matched" || !r.orderID || !(shares > 0) || !(dollars > 0)) {
      return { kind: "UNKNOWN", reason: `unclear order answer (status ${r.status ?? "none"})` };
    }
    const filled = to_micro(shares);
    return {
      kind: "FILLED",
      orderId: r.orderID,
      filledMicro: filled,
      avgPriceCents: avg_cents(to_micro(dollars), filled)!,
    };
  }

  private read_order_error(err: unknown): SubmitOrderResult {
    const reason = err instanceof Error ? err.message : String(err);
    const status = err instanceof ApiError ? err.status : undefined;
    const is_clear_no =
      status !== undefined &&
      status >= 400 &&
      status < 500 &&
      status !== 408 &&
      !reason.toLowerCase().includes("duplicate");
    return { kind: is_clear_no ? "REJECTED" : "UNKNOWN", reason };
  }

  private shape_top(summary: {
    bids: { price: string; size: string }[];
    asks: { price: string; size: string }[];
  }): BookTop {
    // Polymarket returns bids ascending and asks ascending; the top is the
    // last bid (highest) and the last ask (lowest crossing market).
    const top_bid = summary.bids[summary.bids.length - 1];
    const top_ask = summary.asks[summary.asks.length - 1];
    return {
      bestBidCents: top_bid ? Math.round(Number(top_bid.price) * 100) : null,
      bestAskCents: top_ask ? Math.round(Number(top_ask.price) * 100) : null,
      bestBidSize: top_bid ? Number(top_bid.size) : null,
      bestAskSize: top_ask ? Number(top_ask.size) : null,
    };
  }

  // ──────────────── Internals: Gamma ────────────────

  private async fetch_raw_gamma_market(market_id: string): Promise<RawGammaMarket | null> {
    // Use the direct path `/markets/<id>` instead of the list endpoint
    // `/markets?id=…` — gamma's list endpoint silently filters out
    // closed markets (no way to override that without an explicit
    // `closed=true`), which means our resolver poll returns null for
    // every market that has actually resolved and the auto-resolver
    // never fires. The direct path returns the market regardless of
    // closed/archived state.
    const url = new URL(`/markets/${encodeURIComponent(market_id)}`, this.cfg.gammaUrl);
    const res = await fetch(url);
    if (!res.ok) {
      this.log.warn({ market_id, status: res.status }, "gamma fetch returned non-ok");
      return null;
    }
    const body = (await res.json()) as RawGammaMarket[] | RawGammaMarket | null;
    if (!body) return null;
    if (Array.isArray(body)) return body[0] ?? null;
    return body;
  }

  private shape_resolution(raw: RawGammaMarket): GammaResolution {
    const outcomes = parse_string_array(raw.outcomes);
    const outcome_prices = parse_string_array(raw.outcomePrices);
    return {
      closed: !!raw.closed,
      archived: !!raw.archived,
      winningOutcomeIndex: this.derive_winner(outcome_prices, !!raw.closed),
      resolvedAt: this.derive_resolved_at(raw),
      outcomes,
      outcomePrices: outcome_prices,
      conditionId: raw.conditionId ?? null,
      negRisk: !!raw.negRisk,
    };
  }

  /**
   * Conservative winner detection. Only declares a winner when one outcome
   * is unambiguously 1.0 and the other is unambiguously 0.0.
   */
  private derive_winner(prices: string[], closed: boolean): 0 | 1 | null {
    if (!closed) return null;
    if (prices.length < 2) return null;
    const yes = parse_price(prices[0]);
    const no = parse_price(prices[1]);
    if (yes === null || no === null) return null;
    if (yes >= 0.999 && no <= 0.001) return 0;
    if (no >= 0.999 && yes <= 0.001) return 1;
    return null;
  }

  private derive_resolved_at(raw: RawGammaMarket): Date | null {
    if (!raw.closed) return null;
    const candidate = raw.umaEndDate ?? raw.endDate;
    if (!candidate) return null;
    const d = new Date(candidate);
    return Number.isFinite(d.getTime()) ? d : null;
  }

  // ──────────────── Internals: Polygon CTF ────────────────

  private get_polygon_provider(): providers.JsonRpcProvider {
    if (!this.polygon_provider) {
      if (!this.cfg.polygonRpcUrl) {
        throw new Error("polygonRpcUrl is not set");
      }
      this.polygon_provider = new providers.JsonRpcProvider(this.cfg.polygonRpcUrl);
    }
    return this.polygon_provider;
  }

  private get_polygon_signer(): Wallet {
    if (!this.polygon_signer) {
      if (!this.cfg.privateKey) {
        throw new Error("privateKey is not set");
      }
      this.polygon_signer = new Wallet(this.cfg.privateKey, this.get_polygon_provider());
    }
    return this.polygon_signer;
  }

  private async send_redeem(
    condition_id: string,
    polymarket_market_id: string,
  ): Promise<RedeemOutcome> {
    const signer = this.get_polygon_signer();
    const ctf = new Contract(CONDITIONAL_TOKENS_ADDRESS, CTF_ABI, signer);
    this.log.info({ polymarket_market_id, condition_id }, "submitting redeemPositions on Polygon");
    const tx = await ctf["redeemPositions"]!(
      USDC_E_ADDRESS,
      PARENT_COLLECTION_ID,
      condition_id,
      BINARY_INDEX_SETS,
    );
    const receipt = await tx.wait(1);
    return { kind: "submitted", txHash: receipt.transactionHash ?? tx.hash };
  }
}

// ──────────────── Module-level helpers ────────────────

function parse_string_array(input: string | undefined | null): string[] {
  if (!input) return [];
  try {
    const parsed = JSON.parse(input);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((v) => String(v));
  } catch {
    return [];
  }
}

function parse_price(input: string | undefined): number | null {
  if (input === undefined) return null;
  const n = Number(input);
  return Number.isFinite(n) ? n : null;
}

/** Human units ("10.45") to millionths. */
function to_micro(value: string | number): bigint {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`bad amount from polymarket: ${value}`);
  return BigInt(Math.round(n * 1_000_000));
}

function avg_cents(cost_micro: bigint, filled_micro: bigint): number | null {
  if (filled_micro === 0n) return null;
  return Math.round((Number(cost_micro) / Number(filled_micro)) * 100);
}
