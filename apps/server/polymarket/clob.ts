import type { PriceHistoryPoint, PriceHistoryRange } from "@solmarket/types";

const DEFAULT_CLOB_URL = "https://clob.polymarket.com";

interface RangeMap {
    interval: string;
    fidelity: number;
}

interface HistoryWindow {
    startTs: number;
    endTs: number;
    fidelity: number;
}

const RANGE_TO_CLOB: Record<PriceHistoryRange, RangeMap> = {
    "1h": { interval: "1h", fidelity: 1 },
    "6h": { interval: "6h", fidelity: 5 },
    "1d": { interval: "1d", fidelity: 5 },
    "1w": { interval: "1w", fidelity: 60 },
    "1m": { interval: "1m", fidelity: 60 },
    all: { interval: "max", fidelity: 1440 },
};

interface RawHistoryResponse {
    history?: Array<{ t?: number; p?: number }>;
}

export class ClobClient {
    private readonly base_url: string;

    constructor(base_url: string = DEFAULT_CLOB_URL) {
        this.base_url = base_url;
    }

    async fetch_price_history(
        token_id: string,
        range: PriceHistoryRange | HistoryWindow,
    ): Promise<PriceHistoryPoint[]> {
        const url = new URL("/prices-history", this.base_url);
        url.searchParams.set("market", token_id);
        const params = typeof range === "string" ? RANGE_TO_CLOB[range] : range;
        if ("interval" in params) {
            url.searchParams.set("interval", params.interval);
        } else {
            url.searchParams.set("startTs", String(params.startTs));
            url.searchParams.set("endTs", String(params.endTs));
        }
        url.searchParams.set("fidelity", String(params.fidelity));

        const res = await fetch(
            url,
            typeof range === "string" ? undefined : { signal: AbortSignal.timeout(5_000) },
        );
        if (!res.ok) {
            throw new Error(`clob price-history failed: ${res.status} ${res.statusText}`);
        }
        const raw = (await res.json()) as RawHistoryResponse;
        const points: PriceHistoryPoint[] = [];
        for (const row of raw.history ?? []) {
            if (typeof row.t !== "number" || typeof row.p !== "number") continue;
            if (!Number.isFinite(row.t) || !Number.isFinite(row.p)) continue;
            points.push({ t: row.t, p: row.p });
        }
        return points;
    }
}
