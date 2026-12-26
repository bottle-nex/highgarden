import { spawnSync, which } from "bun";
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

/**
 * Runs before every test file. The tests write to the database, so they must
 * never see the address in .env. They use a throwaway Postgres that is deleted
 * afterwards, or TRADE_TEST_DATABASE_URL, which must be on this computer.
 */
const DATABASE_DIR = resolve(import.meta.dir, "../../../packages/database");

function run(cmd: string[], cwd?: string): void {
    const result = spawnSync(cmd, { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
    if (result.success) return;
    throw new Error(`${cmd.join(" ")} failed\n${result.stdout}\n${result.stderr}`);
}

function start_temporary_postgres(): string {
    if (!which("initdb") || !which("pg_ctl")) {
        throw new Error("install Postgres locally, or set TRADE_TEST_DATABASE_URL to a local one");
    }
    const dir = mkdtempSync(join(tmpdir(), "trade-test-"));
    const data = join(dir, "data");
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    run(["initdb", "-D", data, "-U", "test", "--auth=trust", "--encoding=UTF8", "--locale=C"]);
    const options = `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c fsync=off`;
    run(["pg_ctl", "-D", data, "-l", join(dir, "log"), "-o", options, "-w", "start"]);
    // Bun does not fire "exit" after tests. Here this runs once, at the end.
    afterAll(() => {
        spawnSync(["pg_ctl", "-D", data, "-m", "immediate", "stop"]);
        rmSync(dir, { recursive: true, force: true });
    });
    return `postgresql://test@127.0.0.1:${port}/postgres`;
}

const given_url = process.env.TRADE_TEST_DATABASE_URL;
const url = given_url ?? start_temporary_postgres();
if (!["localhost", "127.0.0.1"].includes(new URL(url).hostname)) {
    throw new Error("TRADE_TEST_DATABASE_URL must be on this computer");
}

Object.assign(process.env, {
    DATABASE_URL: url,
    SERVER_REDIS_URL: "redis://127.0.0.1:1",
    SERVER_PORT: "0",
    SERVER_AUTH_SECRET: "x".repeat(32),
    SERVER_RESEND_API_KEY: "test",
    SERVER_WEB_ORIGIN: "http://localhost",
    SERVER_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    SERVER_SOLANA_RPC_URL: "http://127.0.0.1:1",
    SERVER_POLYMARKET_REST_URL: "http://127.0.0.1:1",
    SERVER_POLYMARKET_GAMMA_URL: "http://127.0.0.1:1",
    SERVER_POLYGON_RPC_URL: "http://127.0.0.1:1",
    SERVER_POLYMARKET_PRIVATE_KEY: "",
    SERVER_POLYMARKET_API_KEY: "",
    SERVER_SOLANA_ADMIN_KEYPAIR: bs58.encode(Keypair.generate().secretKey),
    SERVER_QUOTE_SIGNER_KEYPAIR: bs58.encode(Keypair.generate().secretKey),
    SERVER_HEDGING_ENABLED: "true",
    SERVER_QUOTE_SPREAD_CENTS: "2",
    SERVER_UNHEDGED_DELTA_CAP_USD: "500",
    SERVER_TRADE_HEDGE_TIMEOUT_MS: "200",
    SERVER_TRADE_SOLANA_RETRY_ATTEMPTS: "3",
    SERVER_TRADE_SOLANA_RETRY_BACKOFF_MS: "0",
    SERVER_RECONCILE_TOLERANCE_MICRO: "10000",
    SERVER_SPARE_SALE_AFTER_HOURS: "1",
    SERVER_SPARE_SALE_MAX_SHARES: "1000",
});

// A Prisma client that is already running would ignore the new address.
run(["bunx", "prisma", "migrate", "deploy"], DATABASE_DIR);

const { default: Env } = await import("../config/config.env");
Env.parse_env();
