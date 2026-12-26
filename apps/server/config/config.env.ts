import { z } from "zod";

const env_schema = z.object({
    SERVER_REDIS_URL: z.string(),
    SERVER_PORT: z.coerce.number(),
    SERVER_AUTH_SECRET: z.string().min(32),
    SERVER_RESEND_API_KEY: z.string(),
    SERVER_OTP_TTL_SECONDS: z.coerce.number().default(600),
    SERVER_OTP_COOLDOWN_SECONDS: z.coerce.number().default(60),
    SERVER_OTP_MAX_ATTEMPTS: z.coerce.number().default(5),
    SERVER_WEB_ORIGIN: z.url(),
    SERVER_POLYMARKET_GAMMA_URL: z.url().default("https://gamma-api.polymarket.com"),
    SERVER_AUTH_TOKEN_TTL: z.string().default("7d"),
    SERVER_KEY_ENCRYPTION_KEY: z
        .string()
        .refine(
            (s) => Buffer.from(s, "base64").length === 32,
            "SERVER_KEY_ENCRYPTION_KEY must be 32 bytes when base64-decoded",
        ),
    SERVER_SOLANA_RPC_URL: z.url().default("https://api.devnet.solana.com"),
    SERVER_USDC_MINT: z.string().default("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    SERVER_SOLANA_PROGRAM_ID: z.string().default("2LEm66V2Ys8JbVoQfYbZqCy6YGM1wuPUc843xRx76t3P"),
    SERVER_SOLANA_ADMIN_KEYPAIR: z.string().optional(),
    SERVER_QUOTE_SIGNER_KEYPAIR: z.string().optional(),
    /**
     * Oracle keypair (matches `Config.oracle_signer` on-chain) used by the
     * admin "Resolve Market" button to sign `resolve_market`. Only needed
     * for the manual-resolve flow — the hedger has its own
     * HEDGER_SOLANA_ORACLE_SIGNER_KEYPAIR for the automatic UMA-based
     * resolver. Leave unset in environments that don't expose admin
     * resolve.
     */
    SERVER_SOLANA_ORACLE_KEYPAIR: z.string().optional(),
    SERVER_QUOTE_EXPIRY_SECONDS: z.coerce.number().default(5),
    SERVER_QUOTE_SPREAD_CENTS: z.coerce.number().default(2),
    SERVER_UNHEDGED_DELTA_CAP_USD: z.coerce.number().default(500),
    SERVER_POLYGON_RPC_URL: z.string().url().default("https://polygon-rpc.com"),
    SERVER_POLYMARKET_FUNDER_ADDRESS: z.string().optional(),

    // Polymarket CLOB credentials. Same shape as the hedger's
    // HEDGER_POLYMARKET_* envs but with SERVER_ prefix so each app reads
    // from its own namespace. Both apps point at the same Polygon wallet.
    SERVER_POLYMARKET_REST_URL: z.string().url().default("https://clob.polymarket.com"),
    SERVER_POLYMARKET_PRIVATE_KEY: z.string().optional(),
    SERVER_POLYMARKET_API_KEY: z.string().optional(),
    SERVER_POLYMARKET_API_SECRET: z.string().optional(),
    SERVER_POLYMARKET_API_PASSPHRASE: z.string().optional(),

    // ── Trade flow ──
    /**
     * Main hedging switch. A trade is hedged only when this is "true" AND the
     * market itself is switched on with `bun run hedging on <marketId>`.
     */
    SERVER_HEDGING_ENABLED: z
        .enum(["true", "false"])
        .default("false")
        .transform((s) => s === "true"),
    /** How long a request waits before the user is told "pending". */
    SERVER_TRADE_WAIT_MS: z.coerce.number().default(20_000),
    SERVER_TRADE_RECOVERY_INTERVAL_MS: z.coerce.number().default(5_000),
    /** How often our records are compared with Polymarket and Solana. */
    SERVER_RECONCILE_INTERVAL_MS: z.coerce.number().default(60_000),
    /** Largest gap allowed, in millionths of a share. Covers rounding only. */
    SERVER_RECONCILE_TOLERANCE_MICRO: z.coerce.number().default(10_000),
    SERVER_SPARE_SALE_INTERVAL_MS: z.coerce.number().default(5 * 60_000),
    /** Spare shares older than this are sold back to Polymarket. */
    SERVER_SPARE_SALE_AFTER_HOURS: z.coerce.number().default(1),
    SERVER_SPARE_SALE_MAX_SHARES: z.coerce.number().default(1_000),
    SERVER_TRADE_HEDGE_TIMEOUT_MS: z.coerce.number().default(8000),
    SERVER_TRADE_SOLANA_RETRY_ATTEMPTS: z.coerce.number().default(3),
    SERVER_TRADE_SOLANA_RETRY_BACKOFF_MS: z.coerce.number().default(500),
    /**
     * Feature flag: when "true", POST /api/v1/markets/:id/trade is enabled.
     * Default is "false" so PR 2 lands as a no-op for users; flipping in
     * .env activates the new flow without a redeploy.
     */
    SERVER_TRADE_ENDPOINT_ENABLED: z
        .enum(["true", "false"])
        .default("false")
        .transform((s) => s === "true"),

    // SOL → USDC deposit polling (see SolDepositPoller).
    /**
     * How often the poller scans every user's custodial wallet for new
     * SOL deposits. 30s is a balance between UX latency and Helius rate
     * limits; bump up if you have many users.
     */
    SERVER_DEPOSIT_POLL_INTERVAL_MS: z.coerce.number().default(30_000),
    /**
     * Lamports kept on the custodial wallet after a sweep — must cover at
     * least one SystemProgram::transfer fee for safety. 10_000 = 2x the
     * 5_000 lamport tx fee.
     */
    SERVER_DEPOSIT_SWEEP_RESERVE_LAMPORTS: z.coerce.number().default(10_000),
    /**
     * Minimum balance above the reserve that counts as a "deposit". Lower
     * values surface dust deposits but waste tx fees on tiny amounts.
     * 100_000 lamports (~0.0001 SOL) is roughly $0.014 at SOL = $140.
     */
    SERVER_DEPOSIT_MIN_LAMPORTS: z.coerce.number().default(100_000),
    /**
     * Feature flag. When false the poller never starts — useful if you
     * want the rest of the server up without auto-converting deposits.
     */
    SERVER_DEPOSIT_POLLER_ENABLED: z
        .enum(["true", "false"])
        .default("true")
        .transform((s) => s === "true"),

    // Google News RSS fetcher (see NewsService).
    /**
     * Feature flag. When false the news fetcher short-circuits to empty
     * results — no outbound fetches, no per-market fan-out. Useful as a
     * kill switch when the upstream (Google News) is unreachable.
     */
    SERVER_NEWS_ENABLED: z
        .enum(["true", "false"])
        .default("true")
        .transform((s) => s === "true"),
    /**
     * Per-fetch timeout for a single Google News RSS request. On timeout the
     * request aborts and that market falls back to its last good copy.
     */
    SERVER_NEWS_FETCH_TIMEOUT_MS: z.coerce.number().default(8_000),
});
export let ENV: z.infer<typeof env_schema>;

export default class EnvService {
    public static parse_env() {
        const result = env_schema.safeParse(process.env);
        if (!result.success) {
            console.error("[env] failed to parse server environment:", result.error.issues);
            process.exit(1);
        }
        ENV = result.data;
    }
}
