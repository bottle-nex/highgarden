import { afterAll, beforeAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { OAuth2Client } from "google-auth-library";
import jwt from "jsonwebtoken";

const CLIENT_ID = "test-client.apps.googleusercontent.com";
const VICTIM = "victim@example.com";
const KEY_ID = "test-key";

const new_rsa_key = () =>
    generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
const google_key = new_rsa_key();
const attacker_key = new_rsa_key();

const env: Record<string, string | undefined> = {
    SERVER_AUTH_SECRET: "test-secret-that-is-at-least-32-chars",
    SERVER_AUTH_TOKEN_TTL: "1h",
};
const upsert = mock(async (args: { create: { email: string } }) => ({
    id: "user-1",
    email: args.create.email,
    name: null,
    image: null,
}));

mock.module("../../config/config.env", () => ({ ENV: env }));
mock.module("@solmarket/database", () => ({ prisma: { user: { upsert } } }));
mock.module("../../services/service.keypair", () => ({
    ensure_user_has_keypair: async () => "wallet-1",
}));

const google_certs = spyOn(
    OAuth2Client.prototype,
    "getFederatedSignonCertsAsync",
) as unknown as ReturnType<typeof mock>;

let server: ReturnType<ReturnType<typeof express>["listen"]>;
let url: string;

beforeAll(async () => {
    const { default: SignInController } = await import("./controller.sign-in");
    const app = express();
    app.use(express.json());
    app.post("/sign-in", SignInController.process);
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    url = `http://localhost:${(server.address() as AddressInfo).port}/sign-in`;
});

afterAll(() => {
    server.close();
    mock.restore();
});

beforeEach(() => {
    env.GOOGLE_CLIENT_ID = CLIENT_ID;
    upsert.mockClear();
    google_certs.mockImplementation(async () => ({
        certs: { [KEY_ID]: google_key.publicKey },
        format: "PEM",
    }));
});

function google_token(claims: Record<string, unknown> = {}, private_key = google_key.privateKey) {
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
        {
            iss: "https://accounts.google.com",
            aud: CLIENT_ID,
            sub: "google-user-1",
            email: "Alice@Example.com",
            email_verified: true,
            name: "Alice",
            iat: now,
            exp: now + 3600,
            ...claims,
        },
        private_key,
        { algorithm: "RS256", keyid: KEY_ID },
    );
}

// Always claims to be the victim in the plain body, like the attack does.
function sign_in(id_token?: string) {
    return fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            user: { email: VICTIM },
            account: { provider: "google", id_token },
        }),
    });
}

test("rejects a request that has only an email", async () => {
    const res = await sign_in();
    expect(res.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
});

test("signs in the account Google confirmed, not the email in the body", async () => {
    const res = await sign_in(google_token());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { token: string; user: { email: string } } };
    expect(body.data.user.email).toBe("alice@example.com");
    expect(jwt.decode(body.data.token)).toMatchObject({
        sub: "user-1",
        email: "alice@example.com",
    });
    expect(upsert.mock.calls[0]?.[0]).toMatchObject({
        where: { email: "alice@example.com" },
        create: { name: "Alice" },
    });
});

const past = Math.floor(Date.now() / 1000) - 7200;
const bad_tokens: Array<[string, string]> = [
    ["garbage", "not-a-token"],
    ["signed by someone else", google_token({ email: VICTIM }, attacker_key.privateKey)],
    ["unsigned", jwt.sign({ email: VICTIM, aud: CLIENT_ID }, null, { algorithm: "none" })],
    ["made for another app", google_token({ email: VICTIM, aud: "another-app" })],
    ["from another issuer", google_token({ email: VICTIM, iss: "https://evil.example" })],
    ["expired", google_token({ email: VICTIM, iat: past, exp: past + 3600 })],
    ["with an unverified email", google_token({ email: VICTIM, email_verified: false })],
    ["without an email", google_token({ email: undefined })],
];

test.each(bad_tokens)("rejects a token that is %s", async (_label, id_token) => {
    const res = await sign_in(id_token);
    expect(res.status).toBe(401);
    expect(upsert).not.toHaveBeenCalled();
});

test("rejects every token when GOOGLE_CLIENT_ID is not set", async () => {
    env.GOOGLE_CLIENT_ID = undefined;
    const res = await sign_in(google_token());
    expect(res.status).toBe(500);
    expect(upsert).not.toHaveBeenCalled();
});

test("signs nobody in when Google's keys cannot be loaded", async () => {
    google_certs.mockImplementation(async () => {
        throw new Error("network down");
    });
    const res = await sign_in(google_token());
    expect(res.status).toBe(500);
    expect(upsert).not.toHaveBeenCalled();
});
