import { describe, expect, test } from "bun:test";
import { prisma } from "@solmarket/database";
import { turn_hedging_off, turn_hedging_on } from "../services/trade/hedging-switch";
import type { Checkpoint } from "../services/trade/trade.engine";
import { World } from "./world";

describe("a normal trade", () => {
    test("is hedged once and saved with its hedge", async () => {
        const w = await World.create();
        const view = await w.trade("request-1");
        expect(view).toMatchObject({
            state: "COMPLETED",
            result: { filledShares: 50, pricePaidCents: 52, totalUsd: 26 },
        });
        const trade = await w.get_trade("request-1");
        expect(trade.fill?.hedge).toMatchObject({ status: "FILLED", filledSize: 50 });
        expect(w.poly.sent.size).toBe(1);
        await w.expect_records_match();
    });

    test("sell gives the shares back", async () => {
        const w = await World.create();
        await w.trade("buy-first");
        expect(await w.trade("then-sell", 20, "SELL")).toMatchObject({
            result: { filledShares: 20, pricePaidCents: 46 },
        });
        expect(w.poly.balances.get(w.yes)).toBe(30_000_000n);
        await w.expect_records_match();
    });

    test("still completes when the hedger saved the Solana event first", async () => {
        const w = await World.create();
        w.crash_at = "solana_sent";
        await w.trade("request-1").catch(() => {});
        const before = await w.get_trade("request-1");
        await prisma.fill.create({
            data: {
                userId: w.user_id,
                marketId: w.market_id,
                side: "BUY",
                outcome: "YES",
                price: 52,
                size: 50,
                nonce: before.nonce,
                solanaTxSig: before.solanaTxSig!,
            },
        });
        await w.recover(20_000);
        const trade = await w.get_trade("request-1");
        expect(trade.stage).toBe("COMPLETED");
        expect(trade.fill?.hedge?.status).toBe("FILLED");
        expect(w.poly.sent.size).toBe(1);
        await w.expect_records_match();
    });

    test("with hedging off is saved but sends no Polymarket order", async () => {
        const w = await World.create({ hedging: false });
        expect(await w.trade("request-1")).toMatchObject({ state: "COMPLETED" });
        expect(w.poly.sent.size).toBe(0);
        expect((await w.get_trade("request-1")).hedged).toBe(false);
    });
});

describe("the server stops", () => {
    const points: Checkpoint[] = [
        "created",
        "reserved",
        "order_saved",
        "send_claimed",
        "order_sent",
        "order_settled",
        "solana_saved",
        "solana_sent",
        "completed",
        "undone",
    ];
    for (const point of points) {
        for (const spare of [0, 20, 50]) {
            for (const restart of ["quick", "late"] as const) {
                for (const solana of ["clear", "reject"] as const) {
                    const name = `at ${point}, ${spare} spare, ${restart} restart, solana ${solana}`;
                    test(name, async () => {
                        const w = await World.create();
                        if (spare > 0) await w.add_spare(spare);
                        w.solana.answer = solana;
                        w.crash_at = point;
                        await w.trade("request-1").catch(() => {});
                        await w.recover(restart === "quick" ? 16_000 : 3_600_000);

                        const trade = await w.get_trade("request-1");
                        expect(["COMPLETED", "FAILED"]).toContain(trade.stage);
                        expect(trade.stage === "COMPLETED").toBe(w.solana.landed.has(trade.nonce));
                        expect(trade.fill !== null).toBe(trade.stage === "COMPLETED");
                        expect(w.poly.sent.size).toBeLessThanOrEqual(1);
                        await w.expect_records_match();

                        // The user's app asks again with the same id.
                        const again = await w.trade("request-1");
                        expect(again.state).toBe(trade.stage as "COMPLETED" | "FAILED");
                        expect(w.poly.sent.size).toBeLessThanOrEqual(1);
                        await w.expect_records_match();
                    });
                }
            }
        }
    }
});

describe("Polymarket answers late or not at all", () => {
    test("a timeout is pending, then completes with one order", async () => {
        const w = await World.create();
        w.poly.answer = "slow";
        w.poly.visible_after = Date.now() + 10_000;
        expect(await w.trade("request-1")).toMatchObject({ state: "PENDING" });
        await w.recover(20_000);
        expect((await w.get_trade("request-1")).stage).toBe("COMPLETED");
        await w.expect_records_match();
    });

    test("found only after the user is gone: shares become spare", async () => {
        const w = await World.create();
        w.poly.answer = "lost_reply";
        w.poly.visible_after = Date.now() + 90_000;
        expect(await w.trade("request-1")).toMatchObject({ state: "PENDING" });
        await w.recover(20_000);
        expect((await w.get_trade("request-1")).stage).toBe("FAILED");
        expect(await w.spares()).toMatchObject([{ shares: 50, usedShares: 0 }]);
        await w.expect_records_match();
    });

    test("an order that never arrived is only given up after two minutes", async () => {
        const w = await World.create();
        w.poly.answer = "never_arrived";
        await w.trade("request-1");
        w.skip(60_000);
        await w.worker().recover();
        expect((await w.get_trade("request-1")).stage).toBe("ORDERING");
        w.skip(70_000);
        await w.worker().recover();
        expect((await w.get_trade("request-1")).stage).toBe("FAILED");
        expect(await w.spares()).toEqual([]);
        await w.expect_records_match();
    });

    test("unknown trades on our account stop the market instead of guessing", async () => {
        const w = await World.create();
        w.poly.answer = "never_arrived";
        w.poly.other_order_ids = ["someone-else"];
        await w.trade("request-1");
        w.skip(130_000);
        await w.worker().recover();
        expect((await w.get_trade("request-1")).stage).toBe("NEEDS_REVIEW");
        await expect(w.trade("request-2")).rejects.toMatchObject({ code: "MARKET_PAUSED" });
        // A person looked and saw that nothing filled.
        expect(
            await w.engine().settle_by_hand((await w.get_trade("request-1")).id, 0n, null),
        ).toMatchObject({ state: "FAILED" });
        await w.expect_records_match();
    });

    test("a clear no fails the trade at once", async () => {
        const w = await World.create();
        w.poly.answer = "reject";
        expect(await w.trade("request-1")).toMatchObject({
            state: "FAILED",
            code: "TRADE_UNAVAILABLE",
        });
        await w.expect_records_match();
    });
});

describe("Solana result is unclear", () => {
    test("landed with a lost reply is a success, not spare shares", async () => {
        const w = await World.create();
        w.solana.answer = "lost_reply";
        expect(await w.trade("request-1")).toMatchObject({ state: "COMPLETED" });
        expect(await w.spares()).toEqual([]);
        await w.expect_records_match();
    });

    test("not known yet is pending, and shares become spare only after proof", async () => {
        const w = await World.create();
        w.solana.answer = "never_arrived";
        expect(await w.trade("request-1")).toMatchObject({ state: "PENDING" });
        w.skip(20_000);
        await w.worker().recover();
        expect((await w.get_trade("request-1")).stage).toBe("SUBMITTING");
        expect(await w.spares()).toEqual([]);
        await w.recover(60_000);
        expect((await w.get_trade("request-1")).stage).toBe("FAILED");
        expect(await w.spares()).toMatchObject([{ shares: 50 }]);
        await w.expect_records_match();
    });
});

describe("partial fills", () => {
    test("the user gets whole shares and the rest is not forgotten", async () => {
        const w = await World.create();
        w.poly.fill_ratio = 0.209;
        expect(await w.trade("request-1")).toMatchObject({ result: { filledShares: 10 } });
        expect((await w.get_trade("request-1")).order?.filledMicro).toBe(10_450_000n);
        await w.expect_records_match();
    });

    test("extra shares from a better price become spare", async () => {
        const w = await World.create();
        w.poly.fill_ratio = 1.1;
        expect(await w.trade("request-1")).toMatchObject({ result: { filledShares: 50 } });
        expect(await w.spares()).toMatchObject([{ shares: 5, usedShares: 0 }]);
        await w.expect_records_match();
    });
});

describe("spare shares", () => {
    test("part of a row is used and the rest stays free", async () => {
        const w = await World.create();
        await w.add_spare(100);
        await w.trade("request-1", 30);
        expect(w.poly.sent.size).toBe(0);
        expect(await w.spares()).toMatchObject([{ shares: 100, usedShares: 30 }]);
        await w.expect_records_match();
    });

    test("spare 30 and new 20 are never counted twice when Solana fails", async () => {
        const w = await World.create();
        await w.add_spare(30);
        w.solana.answer = "reject";
        expect(await w.trade("request-1")).toMatchObject({ state: "FAILED" });
        expect(await w.spares()).toMatchObject([
            { shares: 30, usedShares: 0 },
            { shares: 20, usedShares: 0 },
        ]);
        await w.expect_records_match();
    });

    test("two trades at once never use the same shares", async () => {
        const w = await World.create();
        await w.add_spare(60);
        const views = await Promise.all(
            ["request-a", "request-b", "request-c"].map((id) => w.trade(id, 50)),
        );
        for (const v of views) expect(v).toMatchObject({ result: { filledShares: 50 } });
        expect(await w.spares()).toMatchObject([{ usedShares: 60 }]);
        expect(w.poly.balances.get(w.yes)).toBe(150_000_000n);
        await w.expect_records_match();
    });

    test("leaves a new order big enough for Polymarket's $1 minimum", async () => {
        const w = await World.create();
        await w.add_spare(49);
        await w.trade("request-1", 50);
        expect((await w.get_trade("request-1")).order?.requestedShares).toBe(2);
        expect(await w.spares()).toMatchObject([{ usedShares: 48 }]);
        await w.expect_records_match();
    });
});

describe("selling old spare shares", () => {
    const TWO_HOURS = 7_200_000;
    test("a half sale marks only half as sold", async () => {
        const w = await World.create();
        await w.add_spare(50, TWO_HOURS);
        w.poly.fill_ratio = 0.5;
        await w.seller().sell_old_spares();
        expect(await w.spares()).toMatchObject([{ usedShares: 25, liquidatedAt: null }]);
        await w.expect_records_match();
    });

    test("an unclear sale holds the shares until the answer is known", async () => {
        const w = await World.create();
        await w.add_spare(50, TWO_HOURS);
        w.poly.answer = "lost_reply";
        await w.seller().sell_old_spares();
        await w.seller().sell_old_spares();
        expect(w.poly.sent.size).toBe(1);
        expect(await w.spares()).toMatchObject([{ reservedShares: 50, usedShares: 0 }]);
        await w.seller().finish_open_sales();
        expect(await w.spares()).toMatchObject([{ reservedShares: 0, usedShares: 50 }]);
        await w.expect_records_match();
    });

    test("a sale and a trade cannot use the same shares", async () => {
        const w = await World.create();
        await w.add_spare(50, TWO_HOURS);
        await Promise.all([w.seller().sell_old_spares(), w.trade("request-1", 50)]);
        expect((await w.get_trade("request-1")).stage).toBe("COMPLETED");
        await w.expect_records_match();
    });
});

describe("duplicate requests", () => {
    test("the same id many times at once is one trade", async () => {
        const w = await World.create();
        await Promise.all(Array.from({ length: 6 }, () => w.trade("request-1").catch((e) => e)));
        await w.recover(20_000);
        expect(await prisma.trade.count({ where: { marketId: w.market_id } })).toBe(1);
        expect((await w.get_trade("request-1")).stage).toBe("COMPLETED");
        expect(w.poly.sent.size).toBe(1);
        expect(w.solana.landed.size).toBe(1);
        await w.expect_records_match();
    });

    test("the same id for a different trade is refused", async () => {
        const w = await World.create();
        await w.trade("request-1", 50);
        await expect(w.trade("request-1", 60)).rejects.toMatchObject({ code: "DUPLICATE_REQUEST" });
    });

    test("two servers recovering the same trade do no extra work", async () => {
        const w = await World.create();
        w.crash_at = "order_settled";
        await w.trade("request-1").catch(() => {});
        w.skip(20_000);
        await Promise.all([w.worker().recover(), w.worker().recover(), w.worker().recover()]);
        await w.recover(20_000);
        expect((await w.get_trade("request-1")).stage).toBe("COMPLETED");
        expect(w.solana.landed.size).toBe(1);
        await w.expect_records_match();
    });
});

describe("comparing records", () => {
    for (const where of ["polymarket", "solana"] as const) {
        test(`pauses the market after two ${where} mismatches`, async () => {
            const w = await World.create();
            await w.trade("request-1");
            if (where === "polymarket") w.poly.balances.set(w.yes, 49_000_000n);
            else w.solana.totals.yes += 1n;
            const reconciler = w.reconciler();
            await reconciler.run_once();
            const paused = () => prisma.exposure.findUnique({ where: { marketId: w.market_id } });
            expect((await paused())?.paused ?? false).toBe(false);
            await reconciler.run_once();
            expect((await paused())?.paused).toBe(true);
            await expect(w.trade("request-2")).rejects.toMatchObject({ code: "MARKET_PAUSED" });
        });
    }

    test("does not judge a market while a trade is open", async () => {
        const w = await World.create();
        w.poly.answer = "lost_reply";
        w.poly.visible_after = Date.now() + 90_000;
        await w.trade("request-1");
        expect(await w.reconciler().check_market(w.market_id)).toBe("BUSY");
    });
});

describe("the hedging switch", () => {
    test("off stops hedging for the next trade", async () => {
        const w = await World.create();
        await turn_hedging_off(w.market_id);
        await w.trade("request-1");
        expect(w.poly.sent.size).toBe(0);
    });

    test("refuses a market with old trades that were never hedged", async () => {
        const w = await World.create({ hedging: false });
        await w.trade("request-1");
        await expect(turn_hedging_on(w.poly, w.solana, w.market_id)).rejects.toThrow("need 50");
    });
});
