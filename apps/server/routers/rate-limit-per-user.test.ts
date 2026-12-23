import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// Real routers, limiters and auth. Everything that could reach a database,
// a chain or a running server is replaced, so no request has side effects.
Object.assign(process.env, {
    SERVER_REDIS_URL: "redis://127.0.0.1:1",
    SERVER_PORT: "0",
    SERVER_AUTH_SECRET: "test-secret-test-secret-test-secret",
    SERVER_RESEND_API_KEY: "test",
    SERVER_WEB_ORIGIN: "http://localhost:3000",
    SERVER_KEY_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
    SERVER_SOLANA_RPC_URL: "http://127.0.0.1:1",
    SERVER_POLYGON_RPC_URL: "http://127.0.0.1:1",
    SERVER_POLYMARKET_REST_URL: "http://127.0.0.1:1",
    SERVER_TRADE_ENDPOINT_ENABLED: "false",
});
mock.module("../index", () => ({ services: {}, socket_server: undefined }));
mock.module("@solmarket/database", () => ({ prisma: {} }));

let server: Server;
let base_url: string;
let sign: typeof import("../services/service.jwt").signSessionJwt;

beforeAll(async () => {
    // Some controllers log an error when they reach the fake database.
    spyOn(console, "error").mockImplementation(() => {});

    const { default: EnvService } = await import("../config/config.env");
    EnvService.parse_env();

    const { default: express } = await import("express");
    const { default: v1_router } = await import("./v1/router.v1");
    sign = (await import("../services/service.jwt")).signSessionJwt;

    const app = express();
    app.use(express.json());
    app.use("/api/v1", v1_router);
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base_url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

afterAll(() => {
    server?.close();
    mock.restore();
});

async function send(method: string, path: string, user?: string): Promise<number> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (user) headers.authorization = `Bearer ${sign({ sub: user, email: `${user}@test.dev` })}`;
    // The empty body or the fake database stops the request, after the
    // limiter has counted it.
    const res = await fetch(base_url + path, { method, headers, body: "{}" });
    await res.text();
    return res.status;
}

// Each route uses its own pair of users, because routes in the same tier
// share one counter per user. All requests come from the same IP.
const ROUTES: [method: string, path: string, max: number][] = [
    ["POST", "/users/me/withdraw", 5],
    ["POST", "/markets/m1/quote", 30],
    ["POST", "/markets/m1/place-order", 30],
    ["POST", "/markets/m1/trade", 30],
    ["POST", "/markets/m1/comments", 60],
    ["POST", "/markets/m1/claim", 60],
    ["POST", "/users/me/check-deposits", 60],
    ["POST", "/comments/c1/report", 60],
    ["POST", "/bookmarks/m1", 60],
    ["DELETE", "/bookmarks/m1", 60],
];

test.each(ROUTES)("%s %s is limited per user, not per IP", async (method, path, max) => {
    const first = `first:${method}:${path}`;
    const second = `second:${method}:${path}`;

    for (let i = 0; i < max; i++) {
        const status = await send(method, path, first);
        expect(status).not.toBe(429);
        expect(status).not.toBe(401);
    }
    expect(await send(method, path, first)).toBe(429);

    const other_user = await send(method, path, second);
    expect(other_user).not.toBe(429);
    expect(other_user).not.toBe(401);
});

test("requests without a login do not use up a user's withdrawals", async () => {
    for (let i = 0; i < 6; i++) expect(await send("POST", "/users/me/withdraw")).toBe(401);
    expect(await send("POST", "/users/me/withdraw", "after-anonymous")).not.toBe(429);
});
