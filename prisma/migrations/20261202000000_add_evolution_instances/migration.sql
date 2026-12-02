-- Instância do gateway Evolution Go (provedor alternativo de WhatsApp).
CREATE TABLE IF NOT EXISTS "evolution_instances" (
  "accountId" UUID NOT NULL,
  "remoteInstanceId" VARCHAR(120) NOT NULL,
  "remoteInstanceName" VARCHAR(160) NOT NULL,
  "instanceTokenEncrypted" TEXT NOT NULL,
  "webhookSecretEncrypted" TEXT NOT NULL,
  "status" VARCHAR(40) NOT NULL DEFAULT 'PENDING',
  "phoneNumber" VARCHAR(24),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "evolution_instances_pkey" PRIMARY KEY ("accountId")
);

CREATE INDEX IF NOT EXISTS "evolution_instances_remoteInstanceId_idx"
  ON "evolution_instances"("remoteInstanceId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'evolution_instances_accountId_fkey'
  ) THEN
    ALTER TABLE "evolution_instances"
      ADD CONSTRAINT "evolution_instances_accountId_fkey"
      FOREIGN KEY ("accountId") REFERENCES "accounts"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END
$$;
