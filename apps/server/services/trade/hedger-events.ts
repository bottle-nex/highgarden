import { prisma } from "@solmarket/database";
import type { Prisma } from "@solmarket/database";

/** Stops new trades on a market and leaves a note saying why. */
export async function pause_market(
    market_id: string,
    category: string,
    message: string,
    payload: Prisma.InputJsonObject = {},
): Promise<void> {
    console.error(`[${category}] pausing market ${market_id}: ${message}`);
    await prisma.$transaction([
        prisma.exposure.upsert({
            where: { marketId: market_id },
            create: { marketId: market_id, paused: true },
            update: { paused: true },
        }),
        prisma.hedgerEvent.create({
            data: {
                level: "ALERT",
                category,
                message,
                payload: { marketId: market_id, ...payload },
            },
        }),
    ]);
}
