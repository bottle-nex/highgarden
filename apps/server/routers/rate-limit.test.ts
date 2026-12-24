/* global Proxy */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import type { AddressInfo } from "node:net";
import express from "express";
import { Keypair } from "@solana/web3.js";
import EnvService from "../config/config.env";
import { signSessionJwt } from "../services/service.jwt";

// Never let this suite reach a real database, wallet or upstream: use
// throwaway env values, and make every prisma / services access throw.
const TEST_ENV: Record<string, string> = {
    SERVER_REDIS_URL: "redis://127.0.0.1:1",
    SERVER_PORT: "1",
    SERVER_AUTH_SECRET: "test-secret-test-secret-test-secret",
    SERVER_RESEND_API_KEY: "test",
    SERVER_WEB_ORIGIN: "http://localhost:3000",
    SERVER_KEY_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
    SERVER_SOLANA_RPC_URL: "http://127.0.0.1:1",
    SERVER_POLYGON_RPC_URL: "http://127.0.0.1:1",
    SERVER_POLYMARKET_REST_URL: "http://127.0.0.1:1",
    SERVER_POLYMARKET_GAMMA_URL: "http://127.0.0.1:1",
    SERVER_SOLANA_ADMIN_KEYPAIR: JSON.stringify([...Keypair.generate().secretKey]),
    SERVER_QUOTE_SIGNER_KEYPAIR: JSON.stringify([...Keypair.generate().secretKey]),
    SERVER_SOLANA_ORACLE_KEYPAIR: JSON.stringify([...Keypair.generate().secretKey]),
};

function throwing_stub(name: string): object {
    return new Proxy(
        {},
        {
            get() {
                throw new Error(`${name} is not available in tests`);
            },
        },
    );
}

const original_env = { ...process.env };
const original_console_error = console.error;
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let base_url: string;

beforeAll(async () => {
    Object.assign(process.env, TEST_ENV);
    EnvService.parse_env();
    // Stubbed handlers fail on purpose; keep their logs out of the output.
    console.error = () => {};

    mock.module("@solmarket/database", () => ({ prisma: throwing_stub("prisma") }));
    // The real index.ts boots the whole server on import.
    mock.module("../index", () => ({
        services: throwing_stub("services"),
        socket_server: throwing_stub("socket_server"),
    }));

    const { default: v1_router } = await import("./v1/router.v1");
    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json());
    app.use("/api/v1", v1_router);
    await new Promise<void>((resolve) => {
        server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base_url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

afterAll(() => {
    server?.close();
    console.error = original_console_error;
    process.env = original_env;
    mock.restore();
});

let next_id = 0;
/** Limiters live for the whole process, so every test uses fresh users and IPs. */
function new_user(): string {
    const id = `user-${++next_id}`;
    return signSessionJwt({ sub: id, email: `${id}@example.com` });
}
function new_ip(): string {
    return `10.0.0.${++next_id}`;
}

async function send(route: string, ip: string, token?: string): Promise<number> {
    const [method, path] = route.split(" ") as [string, string];
    const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-forwarded-for": ip,
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(base_url + path, { method, headers, body: "{}" });
    await res.text();
    return res.status;
}

async function use_up(route: string, limit: number, ip: string, token?: string) {
    for (let i = 0; i < limit; i++) {
        expect(await send(route, ip, token)).not.toBe(429);
    }
}

const ROUTES: [route: string, limit: number][] = [
    ["POST /users/me/withdraw", 5],
    ["POST /markets/m1/quote", 30],
    ["POST /markets/m1/place-order", 30],
    ["POST /markets/m1/trade", 30],
    ["POST /markets/m1/comments", 60],
    ["POST /markets/m1/claim", 60],
    ["POST /users/me/check-deposits", 60],
    ["POST /comments/c1/report", 60],
    ["POST /bookmarks/m1", 60],
    ["DELETE /bookmarks/m1", 60],
];

describe("per-user rate limits", () => {
    test.each(ROUTES)("%s: users on one IP each get %d requests", async (route, limit) => {
        const ip = new_ip();
        const user_a = new_user();
        const user_b = new_user();

        await use_up(route, limit, ip, user_a);
        expect(await send(route, ip, user_a)).toBe(429);

        expect(await send(route, ip, user_b)).not.toBe(429);
    });

    test("changing IP does not give a user more withdrawals", async () => {
        const user = new_user();
        await use_up("POST /users/me/withdraw", 5, new_ip(), user);
        expect(await send("POST /users/me/withdraw", new_ip(), user)).toBe(429);
    });

    test("logged-out requests get 401 and do not use up anyone's withdrawals", async () => {
        const ip = new_ip();
        for (let i = 0; i < 6; i++) {
            expect(await send("POST /users/me/withdraw", ip)).toBe(401);
        }
        expect(await send("POST /users/me/withdraw", ip, new_user())).not.toBe(429);
    });
});
