import { expect, test } from "bun:test";
import { unhedged_usd } from "./db/exposure";

const fill = { side: "BUY", outcome: "YES", price: 50, size: 100, coveredShares: 0 } as const;

test("a failed or partial hedge still counts as risk", () => {
    expect(unhedged_usd([fill])).toBe(50);
    expect(unhedged_usd([{ ...fill, coveredShares: 60 }])).toBe(20);
    expect(unhedged_usd([{ ...fill, coveredShares: 100 }])).toBe(0);
});

test("selling the same shares back removes the risk at any price", () => {
    expect(unhedged_usd([fill, { ...fill, side: "SELL", price: 30 }])).toBe(0);
});
