ALTER TABLE "provider_exchange_orders" ADD COLUMN "refundConflictOpen" BOOLEAN NOT NULL DEFAULT false;

UPDATE "provider_exchange_orders" AS o
SET "refundConflictOpen" = true
WHERE o.status = 'REFUNDED' AND EXISTS (
  SELECT 1 FROM "payment_notifications" AS n
  WHERE n."eventKey" = 'exchange-paid-after-refund:' || o.id
);
