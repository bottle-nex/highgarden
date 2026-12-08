CREATE TYPE "UsdcWithdrawalStatus" AS ENUM ('PROCESSING', 'COMPLETED', 'FAILED');

CREATE TABLE "UsdcWithdrawal" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "amountRaw" BIGINT NOT NULL,
    "status" "UsdcWithdrawalStatus" NOT NULL DEFAULT 'PROCESSING',
    "txSignature" TEXT,
    "genesisHash" TEXT,
    "signingSlot" BIGINT,
    "lastValidBlockHeight" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UsdcWithdrawal_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "UsdcWithdrawal_txSignature_key" ON "UsdcWithdrawal"("txSignature");
CREATE INDEX "UsdcWithdrawal_userId_createdAt_id_idx" ON "UsdcWithdrawal"("userId", "createdAt", "id");
CREATE INDEX "UsdcWithdrawal_status_id_idx" ON "UsdcWithdrawal"("status", "id");

ALTER TABLE "UsdcWithdrawal" ADD CONSTRAINT "UsdcWithdrawal_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
