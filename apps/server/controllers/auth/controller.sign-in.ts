import type { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "@solmarket/database";
import ResponseWriter from "../../services/service.response";
import { verify_google_id_token } from "../../services/service.google-auth";
import { signSessionJwt } from "../../services/service.jwt";
import { ensure_user_has_keypair } from "../../services/service.keypair";

// Only the Google-signed ID token is read. Anything else in the body (such as
// `user.email`) is written by the caller and must never decide who signs in.
const body_schema = z.object({
    account: z.object({
        provider: z.enum(["google"]),
        id_token: z.string().min(1),
    }),
});

export default class SignInController {
    static async process(req: Request, res: Response) {
        const parsed = body_schema.safeParse(req.body);
        if (!parsed.success) {
            return ResponseWriter.invalid_data(res, "Invalid sign-in payload");
        }

        try {
            const identity = await verify_google_id_token(parsed.data.account.id_token);
            if (!identity) {
                return ResponseWriter.not_authorized(res, "Google sign-in could not be verified");
            }
            const { email, name, image } = identity;

            const user = await prisma.user.upsert({
                where: { email },
                create: {
                    email,
                    name,
                    image,
                    emailVerified: new Date(),
                },
                update: {
                    name: name ?? undefined,
                    image: image ?? undefined,
                    emailVerified: new Date(),
                },
                select: { id: true, email: true, name: true, image: true },
            });

            const walletPublicKey = await ensure_user_has_keypair(user.id);
            const token = signSessionJwt({ sub: user.id, email: user.email });

            return ResponseWriter.success(
                res,
                { user: { ...user, walletPublicKey }, token },
                "Signed in",
            );
        } catch (err) {
            console.error("[sign-in]", err);
            return ResponseWriter.system_error(res);
        }
    }
}
