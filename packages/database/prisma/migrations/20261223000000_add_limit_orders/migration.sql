-- CreateEnum
CREATE TYPE "LimitOrderStatus" AS ENUM ('OPEN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "LimitOrderCloseReason" AS ENUM ('FILLED', 'USER_CANCELLED', 'TIME_EXPIRED', 'MARKET_ENDED', 'MARKET_RESOLVED', 'MARKET_CANCELLED');

-- CreateEnum
CREATE TYPE "LimitOrderExecutionStatus" AS ENUM ('PENDING', 'CONFIRMED', 'FAILED');

-- CreateTable
CREATE TABLE "LimitOrder" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "marketId" TEXT NOT NULL,
    "side" "Side" NOT NULL,
    "outcome" "Outcome" NOT NULL,
    "limitPriceCents" INTEGER NOT NULL,
    "size" INTEGER NOT NULL,
    "filledSize" INTEGER NOT NULL DEFAULT 0,
    "filledCostCents" INTEGER NOT NULL DEFAULT 0,
    "status" "LimitOrderStatus" NOT NULL DEFAULT 'OPEN',
    "closeReason" "LimitOrderCloseReason",
    "waitReason" TEXT,
    "pendingNonce" TEXT,
    "pendingSize" INTEGER NOT NULL DEFAULT 0,
    "cancelRequestedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "requestId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "LimitOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LimitOrderExecution" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "priceCents" INTEGER NOT NULL,
    "size" INTEGER NOT NULL,
    "status" "LimitOrderExecutionStatus" NOT NULL DEFAULT 'PENDING',
    "quoteExpiresAt" TIMESTAMP(3) NOT NULL,
    "txSig" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "LimitOrderExecution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LimitOrder_pendingNonce_key" ON "LimitOrder"("pendingNonce");

-- CreateIndex
CREATE INDEX "LimitOrder_status_marketId_idx" ON "LimitOrder"("status", "marketId");

-- CreateIndex
CREATE INDEX "LimitOrder_userId_status_idx" ON "LimitOrder"("userId", "status");

-- CreateIndex
CREATE INDEX "LimitOrder_userId_closedAt_idx" ON "LimitOrder"("userId", "closedAt");

-- CreateIndex
CREATE UNIQUE INDEX "LimitOrder_userId_requestId_key" ON "LimitOrder"("userId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "LimitOrderExecution_nonce_key" ON "LimitOrderExecution"("nonce");

-- CreateIndex
CREATE INDEX "LimitOrderExecution_orderId_status_idx" ON "LimitOrderExecution"("orderId", "status");

-- AddForeignKey
ALTER TABLE "LimitOrder" ADD CONSTRAINT "LimitOrder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LimitOrder" ADD CONSTRAINT "LimitOrder_marketId_fkey" FOREIGN KEY ("marketId") REFERENCES "Market"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LimitOrderExecution" ADD CONSTRAINT "LimitOrderExecution_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "LimitOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Last line of defence: an order can never be filled for more than its size.
ALTER TABLE "LimitOrder" ADD CONSTRAINT "LimitOrder_filledSize_check" CHECK ("filledSize" >= 0 AND "filledSize" <= "size");
