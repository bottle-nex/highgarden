import { OAuth2Client, type TokenPayload } from "google-auth-library";
import { ENV } from "../config/config.env";

export interface GoogleIdentity {
    email: string;
    name: string | null;
    image: string | null;
}

// Shared so Google's public keys stay cached between sign-ins.
const google_client = new OAuth2Client();

/**
 * Checks that Google signed this ID token for our app, and returns who it
 * belongs to. Returns null when the token cannot be trusted. Throws when we
 * are unable to check it (missing client id, Google's keys unreachable).
 */
export async function verify_google_id_token(id_token: string): Promise<GoogleIdentity | null> {
    // google-auth-library skips the audience check when no audience is given,
    // which would accept tokens issued to any other app. Never let that happen.
    const audience = ENV.GOOGLE_CLIENT_ID;
    if (!audience) {
        throw new Error("GOOGLE_CLIENT_ID is not set, cannot verify Google sign-in");
    }

    // Loaded outside the try so a network failure is not reported as a bad token.
    await google_client.getFederatedSignonCertsAsync();

    let payload: TokenPayload | undefined;
    try {
        const ticket = await google_client.verifyIdToken({ idToken: id_token, audience });
        payload = ticket.getPayload();
    } catch {
        // The library puts the token itself in its error messages, so don't log them.
        return null;
    }

    if (!payload?.email || payload.email_verified !== true) return null;

    return {
        email: payload.email.toLowerCase(),
        name: payload.name ?? null,
        image: payload.picture ?? null,
    };
}
