BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "provider_exchange_orders"
  ADD COLUMN "autoReleasePending" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "provider_exchange_orders_autoReleasePending_createdAt_idx"
  ON "provider_exchange_orders" ("autoReleasePending", "createdAt");
COMMIT;
