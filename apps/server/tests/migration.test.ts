import { expect, test } from "bun:test";
import { SQL, file } from "bun";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const DIR = resolve(import.meta.dir, "../../../packages/database/prisma/migrations");
const NEW = "20261226090000_crash_safe_trades";

/** Old rows go in before the new migration runs, like on a real server. */
test("the migration keeps every old fill, hedge and spare share", async () => {
    const url = new URL(process.env.DATABASE_URL!);
    const name = `migration_${Date.now()}`;
    const admin = new SQL(url.href, { max: 1 });
    await admin.unsafe(`CREATE DATABASE ${name}`);
    url.pathname = `/${name}`;
    const db = new SQL(url.href, { max: 1 });
    const run = async (folder: string) =>
        db.unsafe(await file(join(DIR, folder, "migration.sql")).text());
    try {
        const folders = readdirSync(DIR)
            .filter((f) => /^\d/.test(f))
            .sort();
        for (const folder of folders.filter((f) => f < NEW)) await run(folder);
        await db.unsafe(`
            INSERT INTO "User" ("id", "email") VALUES ('u', 'u@test');
            INSERT INTO "PolyMarket" ("id", "yesTokenId", "noTokenId", "tickSize", "negRisk")
                VALUES ('p', 'yes', 'no', '0.01', false);
            INSERT INTO "Market" ("id", "polyMarketId", "name", "description", "endAt")
                VALUES ('m', 'p', 'm', '', now());
            INSERT INTO "Fill" ("id", "userId", "marketId", "side", "outcome", "price", "size", "solanaTxSig")
                VALUES ('full', 'u', 'm', 'BUY', 'YES', 50, 10, 'a'),
                       ('half', 'u', 'm', 'BUY', 'YES', 50, 10, 'b'),
                       ('none', 'u', 'm', 'SELL', 'NO', 40, 7, 'c');
            INSERT INTO "Hedge" ("id", "fillId", "status", "filledSize", "avgPrice", "updatedAt")
                VALUES ('h1', 'full', 'FILLED', 10, 48, now()),
                       ('h2', 'half', 'PARTIAL', 5, 48, now());
            INSERT INTO "PlatformInventory" ("id", "marketId", "polymarketOrderId", "polymarketTokenId",
                "side", "outcome", "shares", "avgPriceCents", "reason", "nettedAt", "liquidatedAt")
                VALUES ('free', 'm', 'o1', 't', 'BUY', 'YES', 5, 40, 'OTHER', NULL, NULL),
                       ('netted', 'm', 'o2', 't', 'BUY', 'YES', 6, 40, 'OTHER', now(), NULL),
                       ('sold', 'm', 'o3', 't', 'BUY', 'YES', 7, 40, 'OTHER', NULL, now());
        `);
        const fills_before = await db`SELECT * FROM "Fill" ORDER BY "id"`;
        const hedges_before = await db`SELECT * FROM "Hedge" ORDER BY "id"`;
        await run(NEW);

        expect(await db`SELECT * FROM "Fill" ORDER BY "id"`).toEqual(fills_before);
        expect(await db`SELECT * FROM "Hedge" ORDER BY "id"`).toEqual(hedges_before);
        const trades = await db`
            SELECT "fillId", "stage"::text, "hedged", "filledShares" FROM "Trade" ORDER BY "fillId"`;
        expect([...trades]).toEqual([
            { fillId: "full", stage: "COMPLETED", hedged: true, filledShares: 10 },
            { fillId: "half", stage: "COMPLETED", hedged: false, filledShares: 10 },
            { fillId: "none", stage: "COMPLETED", hedged: false, filledShares: 7 },
        ]);
        const spares = await db`
            SELECT "id", "shares" - "usedShares" AS "free" FROM "PlatformInventory" ORDER BY "id"`;
        expect([...spares]).toEqual([
            { id: "free", free: 5 },
            { id: "netted", free: 0 },
            { id: "sold", free: 0 },
        ]);
        const [market] = await db`SELECT "hedgingEnabled" FROM "Market"`;
        expect(market.hedgingEnabled).toBe(false);
        // The database refuses to promise the same shares twice.
        const twice = db`UPDATE "PlatformInventory" SET "reservedShares" = 6 WHERE "id" = 'free'`;
        await expect(twice.execute()).rejects.toThrow("share_counts_check");
    } finally {
        await db.close();
        await admin.unsafe(`DROP DATABASE ${name}`);
        await admin.close();
    }
});
