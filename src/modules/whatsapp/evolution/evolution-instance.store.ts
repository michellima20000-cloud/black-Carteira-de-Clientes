import type { DatabaseClient } from '../../../shared/db/prisma';
import { decryptSecret, encryptSecret } from '../../../shared/security/secret-box';

/**
 * Persistência da instância Evolution (provedor alternativo de WhatsApp).
 *
 * Guarda o identificador da instância criada no gateway, o token da
 * instância e o segredo do webhook — os dois últimos criptografados com
 * AES-256-GCM, igual aos tokens da Meta.
 */
export interface EvolutionInstanceRow {
  accountId: string;
  remoteInstanceId: string;
  remoteInstanceName: string;
  instanceToken: string;
  webhookSecret: string;
  status: string;
  phoneNumber: string | null;
}

export class EvolutionInstanceStore {
  constructor(
    private readonly database: DatabaseClient,
    private readonly encryptionKey: string,
  ) {}

  async ping(): Promise<{ ok: boolean; error: string | null }> {
    try {
      await this.database.evolutionInstance.findFirst({ select: { accountId: true } });
      return { ok: true, error: null };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async load(accountId: string): Promise<EvolutionInstanceRow | null> {
    const row = await this.database.evolutionInstance.findUnique({ where: { accountId } });
    if (!row) return null;

    return {
      accountId: row.accountId,
      remoteInstanceId: row.remoteInstanceId,
      remoteInstanceName: row.remoteInstanceName,
      instanceToken: decryptSecret(row.instanceTokenEncrypted, this.encryptionKey),
      webhookSecret: decryptSecret(row.webhookSecretEncrypted, this.encryptionKey),
      status: row.status,
      phoneNumber: row.phoneNumber,
    };
  }

  async save(input: {
    accountId: string;
    remoteInstanceId: string;
    remoteInstanceName: string;
    instanceToken: string;
    webhookSecret: string;
    status?: string;
    phoneNumber?: string | null;
  }): Promise<void> {
    const instanceTokenEncrypted = encryptSecret(input.instanceToken, this.encryptionKey);
    const webhookSecretEncrypted = encryptSecret(input.webhookSecret, this.encryptionKey);

    await this.database.evolutionInstance.upsert({
      where: { accountId: input.accountId },
      create: {
        accountId: input.accountId,
        remoteInstanceId: input.remoteInstanceId,
        remoteInstanceName: input.remoteInstanceName,
        instanceTokenEncrypted,
        webhookSecretEncrypted,
        status: input.status ?? 'PENDING',
        phoneNumber: input.phoneNumber ?? null,
      },
      update: {
        remoteInstanceId: input.remoteInstanceId,
        remoteInstanceName: input.remoteInstanceName,
        instanceTokenEncrypted,
        webhookSecretEncrypted,
        ...(input.status ? { status: input.status } : {}),
        ...(input.phoneNumber !== undefined ? { phoneNumber: input.phoneNumber } : {}),
        updatedAt: new Date(),
      },
    });
  }

  async updateStatus(
    accountId: string,
    status: string,
    phoneNumber?: string | null,
  ): Promise<void> {
    await this.database.evolutionInstance.updateMany({
      where: { accountId },
      data: {
        status,
        ...(phoneNumber !== undefined ? { phoneNumber } : {}),
        updatedAt: new Date(),
      },
    });
  }

  async clear(accountId: string): Promise<void> {
    await this.database.evolutionInstance.deleteMany({ where: { accountId } });
  }

  /** Procura a conta dona de um webhook (o segredo identifica a instância). */
  async findByWebhookSecret(secret: string): Promise<{ accountId: string } | null> {
    const rows = await this.database.evolutionInstance.findMany({
      select: { accountId: true, webhookSecretEncrypted: true },
    });

    for (const row of rows) {
      try {
        if (decryptSecret(row.webhookSecretEncrypted, this.encryptionKey) === secret) {
          return { accountId: row.accountId };
        }
      } catch {
        // Registro com segredo ilegível: ignora e segue a busca.
      }
    }

    return null;
  }
}
