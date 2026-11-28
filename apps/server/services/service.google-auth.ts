import { createPublicKey } from "node:crypto";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { ENV } from "../config/config.env";

const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v1/certs";
const CERT_REFRESH_INTERVAL_MS = 30_000;
const CERT_REQUEST_TIMEOUT_MS = 5_000;

const certs_schema = z.record(z.string(), z.string().min(1));
const claims_schema = z.object({
    aud: z.string(),
    azp: z.string().optional(),
    exp: z.int().positive(),
    sub: z.string().min(1),
    email: z.email(),
    email_verified: z.literal(true),
    hd: z.string().trim().min(1).optional(),
    name: z.string().nullish(),
    picture: z.string().nullish(),
});

interface GoogleProfile {
    email: string;
    name: string | null;
    image: string | null;
}

interface CachedCertificates {
    certs: Map<string, string>;
    expires_at: number;
}

let cached_certificates: CachedCertificates | undefined;
let pending_refresh: Promise<CachedCertificates> | undefined;
let last_refresh_at = 0;

async function fetch_certificates(): Promise<CachedCertificates> {
    const response = await fetch(GOOGLE_CERTS_URL, {
        redirect: "error",
        signal: AbortSignal.timeout(CERT_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`Google signing certificates are unavailable (HTTP ${response.status})`);
    }

    const received_at = Date.now();
    const parsed = certs_schema.safeParse(await response.json());
    const entries = parsed.success ? Object.entries(parsed.data) : [];
    if (
        !entries.length ||
        !entries.every(([, cert]) => createPublicKey(cert).asymmetricKeyType === "rsa")
    ) {
        throw new Error("Invalid Google signing certificate response");
    }

    const cache_control = response.headers.get("cache-control") ?? "";
    const uncacheable = /(?:^|,)\s*(?:no-cache|no-store)\b/i.test(cache_control);
    const max_age = cache_control.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1];
    const age = Number(response.headers.get("age")) || 0;
    const ttl = uncacheable ? 0 : Math.max(0, Number(max_age ?? 0) - age);

    return {
        certs: new Map(entries),
        expires_at: received_at + ttl * 1000,
    };
}

async function get_certificate(kid: string): Promise<string | undefined> {
    const now = Date.now();
    if (cached_certificates && now < cached_certificates.expires_at) {
        const cert = cached_certificates.certs.get(kid);
        if (cert) return cert;
        // A new key may appear before cache expiry. Throttle misses since the ID is untrusted.
        if (!pending_refresh && now - last_refresh_at < CERT_REFRESH_INTERVAL_MS) return;
    }

    if (!pending_refresh) {
        last_refresh_at = now;
        pending_refresh = fetch_certificates()
            .then((certificates) => {
                cached_certificates = certificates;
                return certificates;
            })
            .finally(() => {
                pending_refresh = undefined;
            });
    }

    return (await pending_refresh).certs.get(kid);
}

export async function verify_google_id_token(id_token: string): Promise<GoogleProfile | null> {
    const client_id = ENV.GOOGLE_CLIENT_ID;
    if (!client_id) {
        throw new Error("GOOGLE_CLIENT_ID is not configured");
    }

    let decoded: ReturnType<typeof jwt.decode>;
    try {
        decoded = jwt.decode(id_token, { complete: true });
    } catch {
        return null;
    }
    if (!decoded || typeof decoded !== "object") return null;

    const { alg, kid } = decoded.header;
    if (alg !== "RS256" || typeof kid !== "string" || !kid) return null;

    const certificate = await get_certificate(kid);
    if (!certificate) return null;
    try {
        const payload = jwt.verify(id_token, certificate, {
            algorithms: ["RS256"],
            audience: client_id,
            issuer: ["accounts.google.com", "https://accounts.google.com"],
        });
        const claims = claims_schema.safeParse(payload);
        if (!claims.success) return null;

        const { azp, email, hd, name, picture } = claims.data;
        if (azp !== undefined && azp !== client_id) return null;

        const normalized_email = email.toLowerCase();
        // Google only confirms current mailbox ownership for Gmail and Workspace.
        if (!hd && !normalized_email.endsWith("@gmail.com")) return null;

        return { email: normalized_email, name: name ?? null, image: picture ?? null };
    } catch (err) {
        if (err instanceof jwt.JsonWebTokenError) return null;
        throw err;
    }
}
