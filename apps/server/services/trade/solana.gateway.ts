import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import type { SolmarketClient } from "@solmarket/contract";
import { ENV } from "../../config/config.env";
import QuoteSignerService from "../service.quote-signer";
import SolanaTradeService from "../service.solana-trade";
import type { PreparedSolanaOrder, SolanaCheck, SolanaGateway, SolanaOrder } from "./trade.types";

/** The trade flow's view of Solana: prepare, send once, then ask what happened. */
export default class LiveSolanaGateway implements SolanaGateway {
    private readonly signer = new QuoteSignerService();
    private readonly trades = new SolanaTradeService();
    private cached_client: SolmarketClient | null = null;

    public async prepare(order: SolanaOrder): Promise<PreparedSolanaOrder> {
        const expires_at = Math.floor(Date.now() / 1000) + ENV.SERVER_QUOTE_EXPIRY_SECONDS;
        const quote = this.signer.sign({
            market: new PublicKey(order.marketPda),
            side: order.side === "BUY" ? 0 : 1,
            outcome: order.outcome === "YES" ? 0 : 1,
            priceCents: order.priceCents,
            sizeShares: order.sizeShares,
            expiresAt: expires_at,
            nonce: Buffer.from(order.nonceHex, "hex"),
        });
        const prepared = await this.trades.prepare_order(order.userId, quote);
        return {
            txSignature: bs58.encode(prepared.signatureBytes),
            rawTransaction: prepared.rawTransaction,
            lastValidBlockHeight: prepared.lastValidBlockHeight,
            quoteSignature: quote.signatureBase64,
            quoteExpiresAt: new Date(expires_at * 1000),
        };
    }

    public async send(raw_transaction: Buffer) {
        try {
            await this.client.connection.sendRawTransaction(raw_transaction, {
                preflightCommitment: "confirmed",
            });
            return { kind: "SENT" as const };
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            // A failed test run means the node did not pass the transaction on.
            // "Already processed" is the exception: it means it is on chain.
            const refused =
                /simulation failed/i.test(reason) && !/already been processed/i.test(reason);
            return { kind: refused ? ("REJECTED" as const) : ("UNKNOWN" as const), reason };
        }
    }

    /**
     * The program creates a small account for each nonce it accepts. That
     * account existing is the proof that the trade happened.
     */
    public async check(input: {
        nonceHex: string;
        txSignature: string;
        lastValidBlockHeight: number;
    }): Promise<SolanaCheck> {
        const { connection } = this.client;
        const [nonce_pda] = this.client.deriveNoncePda(Buffer.from(input.nonceHex, "hex"));
        // Read the height first, then the account at that point or later. The
        // other way round could miss a trade that lands between the two reads.
        const epoch = await connection.getEpochInfo("confirmed");
        const account = await connection.getAccountInfo(nonce_pda, {
            commitment: "confirmed",
            minContextSlot: epoch.absoluteSlot,
        });
        const { value } = await connection.getSignatureStatuses([input.txSignature], {
            searchTransactionHistory: true,
        });
        const status = value[0];
        const is_confirmed =
            status?.confirmationStatus === "confirmed" ||
            status?.confirmationStatus === "finalized";
        if (status && !status.err && is_confirmed) {
            return { state: "LANDED", txSignature: input.txSignature };
        }
        if (account) {
            const signature = await this.find_landed_signature(nonce_pda);
            return signature ? { state: "LANDED", txSignature: signature } : { state: "UNKNOWN" };
        }
        if (status?.err && is_confirmed) return { state: "NOT_LANDED" };
        const is_expired = (epoch.blockHeight ?? 0) > input.lastValidBlockHeight;
        return { state: is_expired ? "NOT_LANDED" : "UNKNOWN" };
    }

    public async get_market_totals(market_pda: string): Promise<{ yes: bigint; no: bigint }> {
        const market = await this.client.fetchMarket(new PublicKey(market_pda));
        return { yes: market.totalYes, no: market.totalNo };
    }

    private async find_landed_signature(nonce_pda: PublicKey): Promise<string | null> {
        const list = await this.client.connection.getSignaturesForAddress(
            nonce_pda,
            { limit: 20 },
            "confirmed",
        );
        return list.findLast((s) => !s.err)?.signature ?? null;
    }

    private get client(): SolmarketClient {
        this.cached_client ??= this.trades.build_client();
        return this.cached_client;
    }
}
