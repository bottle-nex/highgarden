import { describe, expect, test } from "bun:test";
import { LiquidityLedger, plan_fill } from "../services/service.limit-matching";

const buy = (limit_cents: number, remaining: number, levels: [number, number][]) =>
    plan_fill({
        side: "BUY",
        limit_cents,
        spread_cents: 2,
        remaining,
        levels: levels.map(([price, size]) => ({ price, size })),
    });
const sell = (limit_cents: number, remaining: number, levels: [number, number][]) =>
    plan_fill({
        side: "SELL",
        limit_cents,
        spread_cents: 2,
        remaining,
        levels: levels.map(([price, size]) => ({ price, size })),
    });

describe("plan_fill", () => {
    test("BUY fills only when price plus fee is inside the limit", () => {
        expect(buy(55, 10, [[0.54, 100]])).toBeNull();
        expect(buy(55, 10, [[0.53, 100]])).toMatchObject({ size: 10, price_cents: 55 });
    });

    test("SELL fills only when price minus fee is inside the limit", () => {
        expect(sell(55, 10, [[0.56, 100]])).toBeNull();
        expect(sell(55, 10, [[0.57, 100]])).toMatchObject({ size: 10, price_cents: 55 });
    });

    test("gives a better price than the limit when the market has one", () => {
        expect(buy(55, 10, [[0.4, 100]])?.price_cents).toBe(42);
        expect(sell(55, 10, [[0.7, 100]])?.price_cents).toBe(68);
    });

    test("fills only the shares inside the limit", () => {
        const levels: [number, number][] = [
            [0.6, 500],
            [0.53, 20],
            [0.5, 10],
        ];
        expect(buy(55, 100, levels)).toMatchObject({ size: 30, price_cents: 54 });
    });

    test("ignores parts of a share", () => {
        expect(buy(55, 100, [[0.5, 0.9]])).toBeNull();
        expect(buy(55, 100, [[0.5, 7.8]])?.size).toBe(7);
    });

    test("never breaks the limit on any book, including 0.1¢ ticks", () => {
        for (let i = 0; i < 5_000; i++) {
            const limit = 1 + Math.floor(Math.random() * 99);
            const levels = Array.from({ length: 5 }, (): [number, number] => [
                (1 + Math.floor(Math.random() * 998)) / 1_000,
                Math.round(Math.random() * 5_000) / 100,
            ]);
            const bought = buy(limit, 60, levels);
            if (bought) {
                expect(bought.price_cents).toBeLessThanOrEqual(limit);
                expect(bought.price_cents).toBeGreaterThanOrEqual(1);
            }
            const sold = sell(limit, 60, levels);
            if (sold) {
                expect(sold.price_cents).toBeGreaterThanOrEqual(limit);
                expect(sold.price_cents).toBeLessThanOrEqual(99);
            }
        }
    });
});

describe("LiquidityLedger", () => {
    const level = (size: number) => [{ price: 0.53, size }];

    test("does not hand out the same shares twice", () => {
        const ledger = new LiquidityLedger();
        ledger.observe("t", "asks", level(10));
        ledger.take("t", "asks", [{ price_bp: 5_300, size: 10 }]);
        expect(ledger.observe("t", "asks", level(10))).toEqual(level(0));
    });

    test("hands out shares that newly appear", () => {
        const ledger = new LiquidityLedger();
        ledger.observe("t", "asks", level(10));
        ledger.take("t", "asks", [{ price_bp: 5_300, size: 10 }]);
        expect(ledger.observe("t", "asks", level(14))).toEqual(level(4));
    });

    test("gives shares back when a fill did not happen", () => {
        const ledger = new LiquidityLedger();
        ledger.observe("t", "asks", level(10));
        ledger.take("t", "asks", [{ price_bp: 5_300, size: 6 }]);
        ledger.give_back("t", "asks", [{ price_bp: 5_300, size: 6 }]);
        expect(ledger.available("t", "asks")).toEqual(level(10));
    });
});
