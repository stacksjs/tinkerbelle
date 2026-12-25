PRAGMA foreign_keys=OFF;
BEGIN;

-- The commerce bundle is off here, so production never got its license_keys
-- table. Start from an empty one there; an existing table is left as it is.
CREATE TABLE IF NOT EXISTS "license_keys" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "key" TEXT not null,
  "template" TEXT not null,
  "expiry_date" TEXT,
  "status" TEXT,
  "customer_id" INTEGER,
  "product_id" INTEGER,
  "order_id" INTEGER,
  "created_at" TEXT not null default CURRENT_TIMESTAMP,
  "updated_at" TEXT,
  "uuid" TEXT
);

CREATE TABLE "_qb_tmp_license_keys" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "key" TEXT not null,
  "template" TEXT CHECK ("template" IN ('Standard License', 'Premium License', 'Enterprise License')) not null,
  "expiry_date" TEXT,
  "status" TEXT CHECK ("status" IN ('active', 'inactive', 'unassigned', 'revoked', 'refunded')) default 'unassigned',
  "tier" TEXT CHECK ("tier" IN ('standard', 'lifetime', 'team')) default 'standard',
  "updates_until" TEXT,
  "max_devices" INTEGER default 2,
  "seats" INTEGER default 1,
  "email" TEXT,
  "purchase_reference" TEXT,
  "payment_reference" TEXT,
  "provider" TEXT,
  "amount_paid" INTEGER,
  "amount_refunded" INTEGER default 0,
  "currency" TEXT,
  "revoked_at" TEXT,
  "customer_id" INTEGER REFERENCES "customers"("id"),
  "product_id" INTEGER REFERENCES "products"("id"),
  "order_id" INTEGER REFERENCES "orders"("id"),
  "team_id" INTEGER REFERENCES "teams"("id"),
  "created_at" TEXT not null default CURRENT_TIMESTAMP,
  "updated_at" TEXT,
  "uuid" TEXT
);

INSERT INTO "_qb_tmp_license_keys" (
  "id", "key", "template", "expiry_date", "status",
  "customer_id", "product_id", "order_id",
  "created_at", "updated_at", "uuid"
)
SELECT
  "id", "key", "template", "expiry_date", "status",
  "customer_id", "product_id", "order_id",
  "created_at", "updated_at", "uuid"
FROM "license_keys";

DROP TABLE "license_keys";
ALTER TABLE "_qb_tmp_license_keys" RENAME TO "license_keys";

CREATE UNIQUE INDEX IF NOT EXISTS "license_keys_license_keys_key_unique" ON "license_keys" ("key");
CREATE UNIQUE INDEX IF NOT EXISTS "license_keys_license_keys_uuid_unique" ON "license_keys" ("uuid");
CREATE UNIQUE INDEX IF NOT EXISTS "license_keys_purchase_reference_unique" ON "license_keys" ("purchase_reference");
CREATE INDEX IF NOT EXISTS "license_keys_payment_reference_idx" ON "license_keys" ("payment_reference");
CREATE INDEX IF NOT EXISTS "license_keys_email_idx" ON "license_keys" ("email");

CREATE TABLE IF NOT EXISTS "license_activations" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "license_key_id" INTEGER not null REFERENCES "license_keys"("id"),
  "device_hash" TEXT not null,
  "device_name" TEXT,
  "platform" TEXT,
  "app_version" TEXT,
  "license_seat_id" INTEGER,
  "first_seen_at" TEXT not null,
  "last_seen_at" TEXT not null,
  "released_at" TEXT,
  "created_at" TEXT not null default CURRENT_TIMESTAMP,
  "updated_at" TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS "license_activations_license_device_unique" ON "license_activations" ("license_key_id", "device_hash");
CREATE INDEX IF NOT EXISTS "license_activations_license_active_idx" ON "license_activations" ("license_key_id", "released_at");

CREATE TABLE IF NOT EXISTS "license_seats" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "license_key_id" INTEGER not null REFERENCES "license_keys"("id"),
  "team_member_id" INTEGER,
  "user_id" INTEGER not null,
  "email" TEXT not null,
  "assigned_at" TEXT not null,
  "created_at" TEXT not null default CURRENT_TIMESTAMP,
  "updated_at" TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS "license_seats_license_user_unique" ON "license_seats" ("license_key_id", "user_id");
CREATE INDEX IF NOT EXISTS "license_seats_license_email_idx" ON "license_seats" ("license_key_id", "email");

PRAGMA foreign_key_check;
COMMIT;
PRAGMA foreign_keys=ON;
