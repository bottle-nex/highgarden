import Redis from "ioredis";
import { prisma } from "@solmarket/database";
import { ENV } from "../config/config.env";
import { errorHandler } from "../middleware/error-handler";
import BookCache from "./service.book-cache";
import MirrorControlPublisher from "./service.mirror-control";
import MarketLifecyclePublisher from "./service.market-lifecycle";
import PriceHistoryCache from "./service.price-history-cache";
import TokenIndex from "./service.token-index";
import NewsService from "./service.news";
import UserLockService from "./service.user-lock";
import LimitOrdersService from "./service.limit-orders";
import { ClobClient } from "../polymarket/clob";
import SolanaAdminService from "./service.solana-admin";
import NonceSweeperService from "./service.nonce-sweeper";
import TradeIdempotencyService from "./service.trade-idempotency";
import CoinGeckoPriceFeed from "./service.price-feed";
import SolDepositPoller from "./service.sol-deposit-poller";
import RoundAnchorRecorder from "./service.round-anchor";
import FastResolverService from "./service.fast-resolver";

export default class Services {
    public redis!: Redis;
    public book_cache!: BookCache;
    public mirror_control!: MirrorControlPublisher;
    public market_lifecycle!: MarketLifecyclePublisher;
    public clob!: ClobClient;
    public price_history_cache!: PriceHistoryCache;
    public token_index!: TokenIndex;
    public news!: NewsService;
    public solana_admin!: SolanaAdminService;
    public nonce_sweeper!: NonceSweeperService;
    public trade_idempotency!: TradeIdempotencyService;
    public price_feed!: CoinGeckoPriceFeed;
    public sol_deposit_poller!: SolDepositPoller;
    public round_anchor!: RoundAnchorRecorder;
    public fast_resolver!: FastResolverService;
    public user_lock!: UserLockService;
    public limit_orders!: LimitOrdersService;

    public async boot(): Promise<void> {
        this.redis = new Redis(ENV.SERVER_REDIS_URL);
        this.book_cache = new BookCache(ENV.SERVER_REDIS_URL);
        this.mirror_control = new MirrorControlPublisher(this.redis);
        this.market_lifecycle = new MarketLifecyclePublisher(this.redis);
        this.clob = new ClobClient();
        this.price_history_cache = new PriceHistoryCache();
        this.token_index = new TokenIndex(this.redis);
        this.news = new NewsService();
        this.solana_admin = new SolanaAdminService();
        this.nonce_sweeper = new NonceSweeperService();
        this.trade_idempotency = new TradeIdempotencyService(this.redis);
        this.price_feed = new CoinGeckoPriceFeed();
        this.sol_deposit_poller = new SolDepositPoller(this.price_feed);
        this.round_anchor = new RoundAnchorRecorder();
        this.fast_resolver = new FastResolverService(this.solana_admin, this.market_lifecycle);
        this.user_lock = new UserLockService(this.redis);
        this.limit_orders = new LimitOrdersService({
            redis: this.redis,
            lock: this.user_lock,
            book_cache: this.book_cache,
            clob: this.clob,
        });
        await this.token_index.start();
        this.nonce_sweeper.start();
        this.sol_deposit_poller.start();
        // Fire-and-forget: load_symbols hits Postgres and is non-critical to
        // boot. If it throws, the recorder logs and the request handler
        // serving /round-anchor will simply return 404 (no row).
        void this.round_anchor.start();
        // Self-resolves FAST_MOVING markets the moment their window closes
        // using the RoundAnchor snapshots — instant claim UX, at the cost
        // of the close-call risk documented in service.fast-resolver.ts.
        this.fast_resolver.start();
        errorHandler;
    }

    /**
     * Refresh the token→market index used for cross-pipeline log correlation.
     * Mirroring is now demand-driven: per-WS subscribers populate the intent
     * SET and BookCache on first ref, so we no longer pre-warm everything
     * approved at boot — that would have the mirror pulling Polymarket data
     * for markets nobody is watching.
     */
    public async hydrate(): Promise<void> {
        const approved = await prisma.listing.findMany({
            where: { status: "APPROVED" },
            include: { market: { include: { polymarket: true } } },
        });

        const index_entries: Array<{
            token_id: string;
            entry: { marketId: string; marketName: string; outcome: "YES" | "NO" };
        }> = [];
        for (const l of approved) {
            const poly = l.market?.polymarket;
            const market = l.market;
            if (!poly || !market) continue;
            index_entries.push({
                token_id: poly.yesTokenId,
                entry: { marketId: market.id, marketName: market.name, outcome: "YES" },
            });
            index_entries.push({
                token_id: poly.noTokenId,
                entry: { marketId: market.id, marketName: market.name, outcome: "NO" },
            });
        }

        await this.token_index.write(index_entries);

        // Wipe any stale intent left over from prior boots so the mirror
        // converges to "nothing followed" until a user subscribes.
        const stale = await this.mirror_control.intent_snapshot();
        if (stale.length > 0) await this.mirror_control.unsubscribe(stale);
    }
}
