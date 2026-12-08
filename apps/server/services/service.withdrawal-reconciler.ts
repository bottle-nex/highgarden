import { Connection } from "@solana/web3.js";
import { prisma } from "@solmarket/database";
import { ENV } from "../config/config.env";

const POLL_INTERVAL_MS = 5_000;
const BATCH_SIZE = 100;

export default class WithdrawalReconciler {
    private timer: ReturnType<typeof setInterval> | null = null;
    private running = false;
    private after_id: string | undefined;

    public start(): void {
        if (this.timer) return;
        const connection = new Connection(ENV.SERVER_SOLANA_RPC_URL, "finalized");
        void this.tick(connection);
        this.timer = setInterval(() => void this.tick(connection), POLL_INTERVAL_MS);
    }

    public stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    private async tick(connection: Connection): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            const rows = await prisma.usdcWithdrawal.findMany({
                where: { status: "PROCESSING", id: { gt: this.after_id } },
                orderBy: { id: "asc" },
                take: BATCH_SIZE,
                select: {
                    id: true,
                    txSignature: true,
                    genesisHash: true,
                    signingSlot: true,
                    lastValidBlockHeight: true,
                },
            });
            this.after_id = rows.length === BATCH_SIZE ? rows.at(-1)?.id : undefined;
            if (rows.length === 0) return;

            const genesis_hash = await connection.getGenesisHash();
            const pending = rows.flatMap((row) =>
                row.genesisHash === genesis_hash && row.txSignature
                    ? [{ ...row, signature: row.txSignature }]
                    : [],
            );
            if (pending.length === 0) return;

            const root = await connection.getEpochInfo("finalized");
            const statuses = await connection.getSignatureStatuses(
                pending.map((row) => row.signature),
                { searchTransactionHistory: true },
            );
            const completed: string[] = [];
            const failed: string[] = [];
            const expired: { id: string; signingSlot: bigint }[] = [];
            for (const [index, row] of pending.entries()) {
                const status = statuses.value[index];
                if (
                    status &&
                    (status.confirmationStatus === "finalized" ||
                        (status.confirmationStatus == null && status.confirmations === null))
                ) {
                    (status.err ? failed : completed).push(row.id);
                } else if (
                    status === null &&
                    statuses.context.slot >= root.absoluteSlot &&
                    row.signingSlot !== null &&
                    row.lastValidBlockHeight !== null &&
                    root.blockHeight !== undefined &&
                    BigInt(root.blockHeight) > row.lastValidBlockHeight
                ) {
                    expired.push({ id: row.id, signingSlot: row.signingSlot });
                }
            }

            if (completed.length > 0) {
                await prisma.usdcWithdrawal.updateMany({
                    where: { id: { in: completed }, status: "PROCESSING" },
                    data: { status: "COMPLETED" },
                });
            }
            if (failed.length > 0) {
                await prisma.usdcWithdrawal.updateMany({
                    where: { id: { in: failed }, status: "PROCESSING" },
                    data: { status: "FAILED" },
                });
            }
            if (expired.length > 0) {
                // Absence is only evidence if the RPC retains the window in
                // which the transaction could have landed.
                const first_available = BigInt(await connection.getFirstAvailableBlock());
                const expired_ids = expired
                    .filter((row) => first_available <= row.signingSlot)
                    .map((row) => row.id);
                if (expired_ids.length > 0) {
                    await prisma.usdcWithdrawal.updateMany({
                        where: { id: { in: expired_ids }, status: "PROCESSING" },
                        data: { status: "FAILED" },
                    });
                }
            }
        } catch (err) {
            console.error("[withdrawal-reconciler] tick failed", err);
        } finally {
            this.running = false;
        }
    }
}
