-- CreateEnum
CREATE TYPE "EntryType" AS ENUM ('SALE', 'DEBT', 'PAYMENT', 'REVERSAL');

-- CreateEnum
CREATE TYPE "PendingKind" AS ENUM ('SALE', 'DEBT', 'PAYMENT', 'REMINDER_CALL');

-- CreateEnum
CREATE TYPE "PendingStatus" AS ENUM ('PENDING', 'COMMITTED', 'CANCELLED', 'SUPERSEDED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "CallStatus" AS ENUM ('QUEUED', 'IN_PROGRESS', 'ENDED');

-- CreateEnum
CREATE TYPE "CallOutcome" AS ENUM ('PROMISED', 'DISPUTED', 'NO_ANSWER', 'OPTED_OUT', 'WRONG_PERSON', 'UNCLEAR');

-- CreateTable
CREATE TABLE "Trader" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "pinHash" TEXT,
    "pinFailures" INTEGER NOT NULL DEFAULT 0,
    "pinLockedUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Trader_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Customer" (
    "id" TEXT NOT NULL,
    "traderId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT '',
    "phone" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Customer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" TEXT NOT NULL,
    "traderId" TEXT NOT NULL,
    "customerId" TEXT,
    "type" "EntryType" NOT NULL,
    "item" TEXT NOT NULL,
    "quantity" INTEGER,
    "amountKobo" BIGINT NOT NULL,
    "dueDate" DATE,
    "reversesId" TEXT,
    "pendingActionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PendingAction" (
    "id" TEXT NOT NULL,
    "traderId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "kind" "PendingKind" NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "PendingStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "PendingAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReminderCall" (
    "id" TEXT NOT NULL,
    "traderId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "callSid" TEXT,
    "status" "CallStatus" NOT NULL DEFAULT 'QUEUED',
    "outcome" "CallOutcome",
    "promisedDate" DATE,
    "promisedKobo" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "ReminderCall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OptOut" (
    "phone" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OptOut_pkey" PRIMARY KEY ("phone")
);

-- CreateIndex
CREATE UNIQUE INDEX "Trader_phone_key" ON "Trader"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_id_traderId_key" ON "Customer"("id", "traderId");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_traderId_nameKey_label_key" ON "Customer"("traderId", "nameKey", "label");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_reversesId_key" ON "LedgerEntry"("reversesId");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_pendingActionId_key" ON "LedgerEntry"("pendingActionId");

-- CreateIndex
CREATE INDEX "LedgerEntry_traderId_customerId_idx" ON "LedgerEntry"("traderId", "customerId");

-- CreateIndex
CREATE INDEX "PendingAction_traderId_sessionId_status_idx" ON "PendingAction"("traderId", "sessionId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ReminderCall_callSid_key" ON "ReminderCall"("callSid");

-- CreateIndex
CREATE INDEX "ReminderCall_traderId_createdAt_idx" ON "ReminderCall"("traderId", "createdAt");

-- CreateIndex
CREATE INDEX "ReminderCall_phone_createdAt_idx" ON "ReminderCall"("phone", "createdAt");

-- AddForeignKey
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_traderId_fkey" FOREIGN KEY ("traderId") REFERENCES "Trader"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_traderId_fkey" FOREIGN KEY ("traderId") REFERENCES "Trader"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_customerId_traderId_fkey" FOREIGN KEY ("customerId", "traderId") REFERENCES "Customer"("id", "traderId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "LedgerEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PendingAction" ADD CONSTRAINT "PendingAction_traderId_fkey" FOREIGN KEY ("traderId") REFERENCES "Trader"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReminderCall" ADD CONSTRAINT "ReminderCall_traderId_fkey" FOREIGN KEY ("traderId") REFERENCES "Trader"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReminderCall" ADD CONSTRAINT "ReminderCall_customerId_traderId_fkey" FOREIGN KEY ("customerId", "traderId") REFERENCES "Customer"("id", "traderId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Ledger entries are append-only.
CREATE FUNCTION ledger_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger entries are append-only; post a reversing entry';
END $$;

CREATE TRIGGER ledger_no_change BEFORE UPDATE OR DELETE ON "LedgerEntry"
  FOR EACH ROW EXECUTE FUNCTION ledger_is_append_only();
CREATE TRIGGER ledger_no_truncate BEFORE TRUNCATE ON "LedgerEntry"
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_is_append_only();

-- Signs must match the entry type.
ALTER TABLE "LedgerEntry" ADD CONSTRAINT ledger_sign CHECK (
  ("type" IN ('SALE', 'DEBT') AND "amountKobo" > 0)
  OR ("type" = 'PAYMENT' AND "amountKobo" < 0)
  OR ("type" = 'REVERSAL' AND "amountKobo" <> 0 AND "reversesId" IS NOT NULL)
);
ALTER TABLE "LedgerEntry" ADD CONSTRAINT ledger_customer CHECK (
  "type" NOT IN ('DEBT', 'PAYMENT') OR "customerId" IS NOT NULL
);
