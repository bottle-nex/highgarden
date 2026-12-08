-- Record custodial USDC withdrawals before they can be submitted to Solana.
CREATE TYPE "WithdrawalStatus" AS ENUM ('PROCESSING', 'COMPLETED', 'FAILED');
CREATE TYPE "WithdrawalFailure" AS ENUM (
    'USER_NO_WALLET', 'NO_USDC_ACCOUNT', 'INSUFFICIENT_BALANCE',
    'PREPARATION_FAILED', 'TRANSACTION_FAILED', 'EXPIRED'
);

CREATE TABLE "Withdrawal" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "amountRaw" BIGINT NOT NULL,
    "status" "WithdrawalStatus" NOT NULL,
    "failureCode" "WithdrawalFailure",
    "txSignature" TEXT,
    "genesisHash" TEXT,
    "blockhashSlot" BIGINT,
    "lastValidBlockHeight" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Withdrawal_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Withdrawal_txSignature_key" ON "Withdrawal"("txSignature");
CREATE UNIQUE INDEX "Withdrawal_userId_requestId_key" ON "Withdrawal"("userId", "requestId");
CREATE INDEX "Withdrawal_userId_createdAt_id_idx" ON "Withdrawal"("userId", "createdAt", "id");
CREATE INDEX "Withdrawal_status_genesisHash_checkedAt_id_idx"
    ON "Withdrawal"("status", "genesisHash", "checkedAt", "id");

ALTER TABLE "Withdrawal" ADD CONSTRAINT "Withdrawal_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
