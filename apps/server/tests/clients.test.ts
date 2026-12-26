import { serve } from "bun";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Connection, Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import { utils, Wallet } from "ethers";
import { SolmarketClient, TransactionFailedError } from "@solmarket/contract";
import { PolymarketClient } from "@solmarket/polymarket-client";
import LiveSolanaGateway from "../services/trade/solana.gateway";

let answer: () => Response | Promise<Response> = () => new Response("{}");
let order_answer: () => Response = () => new Response("null");
let trades: object[] = [];
const server = serve({
    port: 0,
    fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/version") return Response.json({ version: 2 });
        if (path === "/tick-size") return Response.json({ minimum_tick_size: 0.01 });
        if (path.startsWith("/markets-by-token/")) return Response.json({ condition_id: "0x1" });
        if (path.startsWith("/clob-markets/")) {
            return Response.json({ t: [{ t: "123" }], mts: 0.01, nr: false });
        }
        if (path === "/order") return answer();
        if (path.startsWith("/data/order/")) return order_answer();
        if (path === "/data/trades") return Response.json({ data: trades, next_cursor: "LTE=" });
        return new Response("not found", { status: 404 });
    },
});
afterAll(() => void server.stop(true));

const wallet = Wallet.createRandom();
const poly = new PolymarketClient({
    restUrl: `http://localhost:${server.port}`,
    gammaUrl: `http://localhost:${server.port}`,
    privateKey: wallet.privateKey,
    funderAddress: Wallet.createRandom().address,
    apiKey: "key",
    apiSecret: Buffer.from("secret").toString("base64"),
    apiPassphrase: "pass",
});
const input = {
    tokenId: "123",
    side: "BUY" as const,
    sizeShares: 50,
    priceCents: 50,
    tickSize: "0.01",
    negRisk: false,
};

describe("polymarket client", () => {
    beforeEach(() => {
        trades = [];
        order_answer = () => new Response("null");
    });

    test("the order id is exactly what the wallet signed", async () => {
        const { orderId, signed } = await poly.prepare_market_order(input);
        expect(utils.recoverAddress(orderId, signed.signature)).toBe(wallet.address);
    });

    test("a fill keeps the exact amount", async () => {
        const prepared = await poly.prepare_market_order(input);
        answer = () =>
            Response.json({
                success: true,
                status: "matched",
                orderID: prepared.orderId,
                makingAmount: "5.225",
                takingAmount: "10.45",
            });
        expect(await poly.submit_order(prepared, "BUY")).toEqual({
            kind: "FILLED",
            orderId: prepared.orderId,
            filledMicro: 10_450_000n,
            avgPriceCents: 50,
        });
    });

    test("a gateway error is unknown and a refusal is a clear no", async () => {
        const prepared = await poly.prepare_market_order(input);
        answer = () => new Response("bad gateway", { status: 504 });
        expect((await poly.submit_order(prepared, "BUY")).kind).toBe("UNKNOWN");
        answer = () => Response.json({ success: true, status: "delayed", orderID: "x" });
        expect((await poly.submit_order(prepared, "BUY")).kind).toBe("UNKNOWN");
        answer = () => Response.json({ error: "no orders found to match" }, { status: 400 });
        expect((await poly.submit_order(prepared, "BUY")).kind).toBe("REJECTED");
    });

    test("looks up what really happened to an order", async () => {
        const find = () =>
            poly.find_order({ orderId: "0xabc", tokenId: "123", postedAt: new Date() });
        const trade = {
            taker_order_id: "0xABC",
            trader_side: "TAKER",
            status: "MATCHED",
            size: "10.45",
            price: "0.5",
        };
        expect(await find()).toEqual({ state: "NOT_FOUND", otherOrderIds: [] });
        order_answer = () => Response.json({ status: "MATCHED", size_matched: "10.45" });
        expect(await find()).toEqual({ state: "NOT_FINAL" });
        trades = [trade, { ...trade, taker_order_id: "0xother", size: "99" }];
        expect(await find()).toEqual({
            state: "FINAL",
            filledMicro: 10_450_000n,
            avgPriceCents: 50,
        });
        order_answer = () => new Response("down", { status: 500 });
        await expect(find()).rejects.toThrow();
    });
});

describe("solana", () => {
    const payer = Keypair.generate();
    const program = Keypair.generate().publicKey;
    const make_client = (connection: object) =>
        new SolmarketClient({ connection: connection as Connection, programId: program });

    test("a transaction that failed on chain is an error, not a success", async () => {
        const client = make_client({
            sendRawTransaction: async () => "SIG",
            confirmTransaction: async () => ({ value: { err: { Custom: 6001 } } }),
        });
        const tx = new Transaction({
            feePayer: payer.publicKey,
            recentBlockhash: program.toBase58(),
        });
        tx.add(
            SystemProgram.transfer({
                fromPubkey: payer.publicKey,
                toPubkey: program,
                lamports: 1,
            }),
        );
        tx.sign(payer);
        const sending = client.sendAndConfirm({
            signatureBytes: tx.signature!,
            rawTransaction: tx.serialize(),
            blockhash: program.toBase58(),
            lastValidBlockHeight: 1,
        });
        await expect(sending).rejects.toBeInstanceOf(TransactionFailedError);
    });

    const check = (chain: {
        height: number;
        account?: boolean;
        status?: object | null;
        history?: object[];
    }) => {
        const gateway = new LiveSolanaGateway();
        Object.assign(gateway, {
            cached_client: make_client({
                getEpochInfo: async () => ({ blockHeight: chain.height, absoluteSlot: 1 }),
                getAccountInfo: async () => (chain.account ? {} : null),
                getSignatureStatuses: async () => ({ value: [chain.status ?? null] }),
                getSignaturesForAddress: async () => chain.history ?? [],
            }),
        });
        return gateway.check({
            nonceHex: "aa".repeat(16),
            txSignature: "S",
            lastValidBlockHeight: 100,
        });
    };

    test("decides from the chain, and only says no with proof", async () => {
        const ok = { confirmationStatus: "confirmed", err: null };
        const failed = { confirmationStatus: "confirmed", err: { Custom: 1 } };
        expect(await check({ height: 50, status: ok })).toEqual({
            state: "LANDED",
            txSignature: "S",
        });
        expect(await check({ height: 50 })).toEqual({ state: "UNKNOWN" });
        expect(await check({ height: 101 })).toEqual({ state: "NOT_LANDED" });
        expect(await check({ height: 50, status: failed })).toEqual({ state: "NOT_LANDED" });
        // An earlier attempt landed. The nonce account proves it.
        const history = [
            { signature: "bad", err: {} },
            { signature: "first", err: null },
        ];
        expect(await check({ height: 101, account: true, history })).toEqual({
            state: "LANDED",
            txSignature: "first",
        });
    });
});
