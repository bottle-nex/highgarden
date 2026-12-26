-- CreateEnum
CREATE TYPE "TradeStage" AS ENUM ('CREATED', 'RESERVED', 'ORDERING', 'HEDGED', 'SUBMITTING', 'COMPLETED', 'FAILED', 'NEEDS_REVIEW');

-- CreateEnum
CREATE TYPE "SpareReservationStatus" AS ENUM ('ACTIVE', 'USED', 'RELEASED');

-- CreateEnum
CREATE TYPE "PolymarketOrderStatus" AS ENUM ('OPEN', 'SETTLED');

-- AlterTable
ALTER TABLE "Market" ADD COLUMN     "hedgingEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "PlatformInventory" ADD COLUMN     "reservedShares" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "usedShares" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "Trade" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "marketId" TEXT NOT NULL,
    "side" "Side" NOT NULL,
    "outcome" "Outcome" NOT NULL,
    "requestedShares" INTEGER NOT NULL,
    "hedged" BOOLEAN NOT NULL,
    "stage" "TradeStage" NOT NULL DEFAULT 'CREATED',
    "version" INTEGER NOT NULL DEFAULT 0,
    "nonce" TEXT NOT NULL,
    "filledShares" INTEGER,
    "hedgeAvgCents" INTEGER,
    "userPriceCents" INTEGER,
    "solanaTxSig" TEXT,
    "solanaLastValidBlockHeight" BIGINT,
    "solanaAttempts" INTEGER NOT NULL DEFAULT 0,
    "failureCode" TEXT,
    "failureStatus" INTEGER,
    "failureMessage" TEXT,
    "fillId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "Trade_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PolymarketOrder" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "marketId" TEXT NOT NULL,
    "tradeId" TEXT,
    "inventoryId" TEXT,
    "tokenId" TEXT NOT NULL,
    "side" "Side" NOT NULL,
    "outcome" "Outcome" NOT NULL,
    "requestedShares" INTEGER NOT NULL,
    "limitCents" INTEGER NOT NULL,
    "status" "PolymarketOrderStatus" NOT NULL DEFAULT 'OPEN',
    "postedAt" TIMESTAMP(3),
    "filledMicro" BIGINT NOT NULL DEFAULT 0,
    "avgPriceCents" INTEGER,
    "settledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PolymarketOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpareReservation" (
    "id" TEXT NOT NULL,
    "tradeId" TEXT NOT NULL,
    "inventoryId" TEXT NOT NULL,
    "shares" INTEGER NOT NULL,
    "status" "SpareReservationStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpareReservation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HedgeBaseline" (
    "marketId" TEXT NOT NULL,
    "yesMicro" BIGINT NOT NULL,
    "noMicro" BIGINT NOT NULL,
    "solanaYes" BIGINT NOT NULL,
    "solanaNo" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HedgeBaseline_pkey" PRIMARY KEY ("marketId")
);

-- CreateIndex
CREATE UNIQUE INDEX "Trade_nonce_key" ON "Trade"("nonce");

-- CreateIndex
CREATE UNIQUE INDEX "Trade_fillId_key" ON "Trade"("fillId");

-- CreateIndex
CREATE INDEX "Trade_stage_updatedAt_idx" ON "Trade"("stage", "updatedAt");

-- CreateIndex
CREATE INDEX "Trade_marketId_stage_idx" ON "Trade"("marketId", "stage");

-- CreateIndex
CREATE UNIQUE INDEX "Trade_userId_requestId_key" ON "Trade"("userId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "PolymarketOrder_orderId_key" ON "PolymarketOrder"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "PolymarketOrder_tradeId_key" ON "PolymarketOrder"("tradeId");

-- CreateIndex
CREATE INDEX "PolymarketOrder_status_createdAt_idx" ON "PolymarketOrder"("status", "createdAt");

-- CreateIndex
CREATE INDEX "PolymarketOrder_marketId_status_idx" ON "PolymarketOrder"("marketId", "status");

-- CreateIndex
CREATE INDEX "SpareReservation_inventoryId_status_idx" ON "SpareReservation"("inventoryId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "SpareReservation_tradeId_inventoryId_key" ON "SpareReservation"("tradeId", "inventoryId");

-- AddForeignKey
ALTER TABLE "Trade" ADD CONSTRAINT "Trade_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trade" ADD CONSTRAINT "Trade_marketId_fkey" FOREIGN KEY ("marketId") REFERENCES "Market"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trade" ADD CONSTRAINT "Trade_fillId_fkey" FOREIGN KEY ("fillId") REFERENCES "Fill"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PolymarketOrder" ADD CONSTRAINT "PolymarketOrder_marketId_fkey" FOREIGN KEY ("marketId") REFERENCES "Market"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PolymarketOrder" ADD CONSTRAINT "PolymarketOrder_tradeId_fkey" FOREIGN KEY ("tradeId") REFERENCES "Trade"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PolymarketOrder" ADD CONSTRAINT "PolymarketOrder_inventoryId_fkey" FOREIGN KEY ("inventoryId") REFERENCES "PlatformInventory"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpareReservation" ADD CONSTRAINT "SpareReservation_tradeId_fkey" FOREIGN KEY ("tradeId") REFERENCES "Trade"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpareReservation" ADD CONSTRAINT "SpareReservation_inventoryId_fkey" FOREIGN KEY ("inventoryId") REFERENCES "PlatformInventory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HedgeBaseline" ADD CONSTRAINT "HedgeBaseline_marketId_fkey" FOREIGN KEY ("marketId") REFERENCES "Market"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Shares can never be promised twice. The database itself enforces this.
-- Move old spare shares over: rows already netted or liquidated count as used.
UPDATE "PlatformInventory" SET "usedShares" = "shares"
WHERE "nettedAt" IS NOT NULL OR "liquidatedAt" IS NOT NULL;

ALTER TABLE "PlatformInventory" ADD CONSTRAINT "PlatformInventory_share_counts_check"
CHECK ("reservedShares" >= 0 AND "usedShares" >= 0 AND "reservedShares" + "usedShares" <= "shares");

-- Give every old fill a finished trade record. Fill and Hedge rows are not
-- changed, so no history is lost.
INSERT INTO "Trade" (
    "id", "requestId", "userId", "marketId", "side", "outcome", "requestedShares", "hedged",
    "stage", "nonce", "filledShares", "hedgeAvgCents", "userPriceCents", "solanaTxSig",
    "fillId", "createdAt", "updatedAt", "completedAt"
)
SELECT
    'legacy-' || f."id", 'legacy-' || f."id", f."userId", f."marketId", f."side", f."outcome",
    f."size", COALESCE(h."filledSize", 0) >= f."size", 'COMPLETED',
    COALESCE(f."nonce", 'legacy-' || f."id"), f."size", h."avgPrice", f."price", f."solanaTxSig",
    f."id", f."createdAt", f."createdAt", f."createdAt"
FROM "Fill" f
LEFT JOIN "Hedge" h ON h."fillId" = f."id";
