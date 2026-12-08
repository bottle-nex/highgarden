import { Connection, type SignatureStatus } from "@solana/web3.js";
import { prisma, type WithdrawalFailure } from "@solmarket/database";
import { ENV } from "../config/config.env";

const POLL_INTERVAL_MS = 5_000;
const BATCH_SIZE = 100;

export default class WithdrawalPoller {
    private timer: ReturnType<typeof setInterval> | null = null;
    private running = false;
    private connection: Connection | null = null;

    public start(): void {
        if (this.timer) return;
        void this.tick();
        this.timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
    }

    public stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    private async tick(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            await this.reconcile();
        } catch (err) {
            console.error("[withdrawal-poller] reconciliation failed", err);
        } finally {
            this.running = false;
        }
    }

    private async reconcile(): Promise<void> {
        if (
            !(await prisma.withdrawal.findFirst({
                where: { status: "PROCESSING" },
                select: { id: true },
            }))
        )
            return;

        const connection = (this.connection ??= new Connection(ENV.SERVER_SOLANA_RPC_URL));
        const genesisHash = await connection.getGenesisHash();
        const rows = await prisma.withdrawal.findMany({
            where: { status: "PROCESSING", genesisHash },
            orderBy: [{ checkedAt: "asc" }, { id: "asc" }],
            take: BATCH_SIZE,
            select: {
                id: true,
                txSignature: true,
                blockhashSlot: true,
                lastValidBlockHeight: true,
            },
        });
        if (!rows.length) return;

        const signed = rows.flatMap((row) => {
            if (
                !row.txSignature ||
                row.blockhashSlot === null ||
                row.lastValidBlockHeight === null
            ) {
                console.error("[withdrawal-poller] missing transaction metadata", row.id);
                return [];
            }
            return [
                {
                    id: row.id,
                    signature: row.txSignature,
                    blockhashSlot: row.blockhashSlot,
                    lastValidBlockHeight: row.lastValidBlockHeight,
                },
            ];
        });

        const checkedAt = new Date();
        try {
            if (!signed.length) return;
            const recent = await connection.getSignatureStatuses(
                signed.map((row) => row.signature),
            );
            const missing = [];
            for (const [i, row] of signed.entries()) {
                const status = recent.value[i];
                if (status?.confirmationStatus === "finalized") {
                    await this.settle(row.id, status);
                } else if (status === null) {
                    missing.push(row);
                }
            }
            if (!missing.length) return;

            const root = await connection.getEpochInfo("finalized");
            const block_height = root.blockHeight;
            if (block_height === undefined) return;
            const expired = missing.filter((row) => block_height > row.lastValidBlockHeight);
            if (!expired.length) return;

            const history = await connection.getSignatureStatuses(
                expired.map((row) => row.signature),
                { searchTransactionHistory: true },
            );
            // A null result only proves expiry if the lookup saw the finalized
            // root and the RPC still has ledger history from the signing slot.
            const first_slot =
                history.value.includes(null) && history.context.slot >= root.absoluteSlot
                    ? await connection.getFirstAvailableBlock()
                    : null;
            for (const [i, row] of expired.entries()) {
                const status = history.value[i];
                if (status?.confirmationStatus === "finalized") {
                    await this.settle(row.id, status);
                } else if (
                    status === null &&
                    first_slot !== null &&
                    first_slot <= row.blockhashSlot
                ) {
                    await this.settle(row.id, null);
                }
            }
        } finally {
            await prisma.withdrawal.updateMany({
                where: {
                    id: { in: rows.map((row) => row.id) },
                    status: "PROCESSING",
                    checkedAt: { lt: checkedAt },
                },
                data: { checkedAt },
            });
        }
    }

    private async settle(id: string, result: SignatureStatus | null): Promise<void> {
        const failureCode: WithdrawalFailure | null =
            result === null ? "EXPIRED" : result.err === null ? null : "TRANSACTION_FAILED";
        await prisma.withdrawal.updateMany({
            where: { id, status: "PROCESSING" },
            data: { status: failureCode ? "FAILED" : "COMPLETED", failureCode },
        });
    }
}
