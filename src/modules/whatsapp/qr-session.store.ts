import type { AuthenticationCreds, SignalDataSet, SignalKeyStore } from '@whiskeysockets/baileys';
import type { DatabaseClient } from '../../shared/db/prisma';
import { decryptSecret, encryptSecret } from '../../shared/security/secret-box';

/**
 * Serialização de Buffers no formato usado pelo Baileys.
 *
 * Implementado localmente (em vez de importar `BufferJSON` do Baileys) para que
 * o pacote do Baileys NÃO seja carregado durante o boot da API — assim uma
 * falha na biblioteca jamais derruba o serviço inteiro.
 */
function bufferReplacer(_key: string, value: unknown): unknown {
  if (Buffer.isBuffer(value)) {
    return { type: 'Buffer', data: Array.from(value) };
  }
  return value;
}

function bufferReviver(_key: string, value: unknown): unknown {
  if (
    value &&
    typeof value === 'object' &&
    (value as { type?: unknown }).type === 'Buffer' &&
    Array.isArray((value as { data?: unknown }).data)
  ) {
    return Buffer.from((value as { data: number[] }).data);
  }
  return value;
}

function stringifyWithBuffers(value: unknown): string {
  return JSON.stringify(value, bufferReplacer);
}

function parseWithBuffers<T>(value: string): T {
  return JSON.parse(value, bufferReviver) as T;
}

export type StoredSessionStatus = 'PENDING' | 'CONNECTED' | 'DISCONNECTED';

/**
 * Verifica se as credenciais guardadas podem ser usadas para abrir um socket.
 *
 * O Baileys exige `noiseKey` e `signedIdentityKey` (com `private` e `public`)
 * logo no handshake: sem eles a conexão morre com
 * "Cannot read properties of undefined (reading 'public')".
 *
 * Credenciais vazias (`{}`) aparecem quando a linha da sessão foi criada por
 * uma gravação de chaves ou de status — por isso a validação é feita sempre
 * que a sessão é carregada, e não só na gravação.
 */
export function isUsableBaileysCreds(value: unknown): value is AuthenticationCreds {
  if (!value || typeof value !== 'object') return false;

  const creds = value as Partial<AuthenticationCreds>;
  const noiseKey = creds.noiseKey as { private?: unknown; public?: unknown } | undefined;
  const identityKey = creds.signedIdentityKey as
    | { private?: unknown; public?: unknown }
    | undefined;

  return Boolean(
    noiseKey?.private &&
      noiseKey?.public &&
      identityKey?.private &&
      identityKey?.public,
  );
}

/**
 * Informa se as credenciais provêm de um pareamento CONCLUÍDO.
 *
 * O Baileys não marca `creds.registered = true` no fluxo do QR Code — esse
 * sinal só existe no fluxo do código de pareamento. Como referência, o
 * `configureSuccessfulPairing` grava `me`, `account`, `signalIdentities` e
 * `platform` (e nada mais).
 *
 * Detectar o pareamento por `creds.me` sozinho não funciona: no fluxo do
 * código de pareamento o `me` é definido ANTES de o usuário confirmar o
 * pareamento. Por isso exigimos também `account` (ou a identidade de sinal),
 * que só existem depois do `pair-success`.
 *
 * Sem essa distinção, o 515 ("Stream Errored - restart required") que o
 * WhatsApp envia logo após o pareamento — e que é o comportamento esperado —
 * era tratado como falha: as credenciais eram apagadas e o usuário voltava
 * para a tela de QR Code, num laço infinito.
 */
export function isPairedBaileysCreds(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;

  const creds = value as Partial<AuthenticationCreds>;
  const me = creds.me as { id?: unknown } | undefined;
  if (!me?.id) return false;

  if (creds.account) return true;

  const identities = creds.signalIdentities as unknown[] | undefined;
  return Array.isArray(identities) && identities.length > 0;
}

export interface WhatsappSessionRow {
  accountId: string;
  status: StoredSessionStatus;
  phoneNumber: string | null;
  creds: AuthenticationCreds | null;
  keys: Record<string, Record<string, unknown>>;
}

/**
 * Converte o valor bruto de `app-state-sync-key` no objeto proto que o
 * Baileys v6 espera (mesma lógica do `use-multi-file-auth-state` oficial).
 * Sem essa conversão o handshake falha com o erro 515
 * ("Stream Errored - restart required").
 */
export type AppStateSyncKeyConverter = (value: unknown) => unknown;

/**
 * Persistência da sessão do WhatsApp Web (Baileys) no Postgres.
 *
 * Credenciais e chaves de sinal são gravadas criptografadas e restauradas a
 * cada start da API, evitando que o usuário precise escanear o QR novamente.
 *
 * Usa o model `WhatsappSession` do Prisma (sem SQL manual) para que a
 * persistência funcione em qualquer ambiente com as migrations aplicadas.
 */
export class WhatsappSessionStore {
  /** Cache em memória das chaves de sinal (evita perder o handshake em restarts). */
  private readonly caches = new Map<string, Record<string, Record<string, unknown>>>();

  constructor(
    private readonly database: DatabaseClient,
    private readonly encryptionKey: string,
  ) {}

  /** Verifica se a tabela de sessões está disponível no banco. */
  async ping(): Promise<{ ok: boolean; error: string | null }> {
    try {
      await this.database.whatsappSession.findFirst({ select: { accountId: true } });
      return { ok: true, error: null };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async load(accountId: string): Promise<WhatsappSessionRow | null> {
    const row = await this.database.whatsappSession.findUnique({ where: { accountId } });
    if (!row) return null;

    const creds = row.creds
      ? parseWithBuffers<AuthenticationCreds>(decryptSecret(row.creds, this.encryptionKey))
      : null;

    return {
      accountId: row.accountId,
      status: row.status as StoredSessionStatus,
      phoneNumber: row.phoneNumber,
      // Credenciais incompletas (ex.: `{}`) não servem para abrir um socket —
      // devolvidas como `null`, o que faz o gerenciador recomeçar do zero.
      creds: isUsableBaileysCreds(creds) ? creds : null,
      keys: row.keys
        ? parseWithBuffers<Record<string, Record<string, unknown>>>(
            decryptSecret(row.keys, this.encryptionKey),
          )
        : {},
    };
  }

  async saveCredentials(accountId: string, creds: AuthenticationCreds): Promise<void> {
    const payload = encryptSecret(stringifyWithBuffers(creds), this.encryptionKey);

    await this.database.whatsappSession.upsert({
      where: { accountId },
      create: {
        accountId,
        status: 'PENDING',
        creds: payload,
        keys: this.encryptedEmptyKeys(),
      },
      update: {
        creds: payload,
        updatedAt: new Date(),
      },
    });
  }

  /**
   * Grava só as chaves de sinal.
   *
   * Usa `updateMany` (e não `upsert`) de propósito: se a linha ainda não
   * existe, ela NÃO é criada aqui. Criar com credenciais vazias fazia a
   * sessão seguinte abrir com um credencial quebrado — o Baileys morria no
   * handshake com "Cannot read properties of undefined (reading 'public')".
   * A linha nasce em `saveCredentials`, que grava credenciais de verdade.
   */
  async saveKeys(accountId: string, keys: Record<string, Record<string, unknown>>): Promise<void> {
    const payload = encryptSecret(stringifyWithBuffers(keys), this.encryptionKey);

    await this.database.whatsappSession.updateMany({
      where: { accountId },
      data: { keys: payload, updatedAt: new Date() },
    });
  }

  /**
   * Atualiza o status da sessão sem tocar nas credenciais.
   *
   * Mesma razão de `saveKeys`: nunca criar a linha com credenciais vazias.
   */
  async updateStatus(
    accountId: string,
    status: StoredSessionStatus,
    phoneNumber?: string | null,
  ): Promise<void> {
    await this.database.whatsappSession.updateMany({
      where: { accountId },
      data: {
        status,
        ...(phoneNumber ? { phoneNumber } : {}),
        updatedAt: new Date(),
      },
    });
  }

  async clear(accountId: string): Promise<void> {
    await this.database.whatsappSession.deleteMany({ where: { accountId } });
  }

  /** Implementação do SignalKeyStore do Baileys backed pelo Postgres. */
  createKeyStore(
    accountId: string,
    initial: Record<string, Record<string, unknown>>,
    options: { convertAppStateSyncKey?: AppStateSyncKeyConverter | undefined } = {},
  ): SignalKeyStore {
    const persisted = structuredClone(initial);
    const cached = this.caches.get(accountId);

    const cache: Record<string, Record<string, unknown>> = {};
    for (const [type, values] of Object.entries(persisted)) {
      cache[type] = { ...values };
    }
    if (cached) {
      for (const [type, values] of Object.entries(cached)) {
        cache[type] = { ...(cache[type] ?? {}), ...values };
      }
    }
    this.caches.set(accountId, cache);

    const saveKeys = (keys: Record<string, Record<string, unknown>>) =>
      this.saveKeys(accountId, keys);

    return {
      get: (type: string, ids: string[]) => {
        const data: Record<string, unknown> = {};
        const bucket = cache[type] ?? {};
        for (const id of ids) {
          const value = bucket[id];
          if (value === undefined) continue;

          if (type === 'app-state-sync-key' && options.convertAppStateSyncKey) {
            try {
              data[id] = options.convertAppStateSyncKey(value);
              continue;
            } catch {
              // Sem conversão o valor bruto é usado (evita quebrar o socket).
            }
          }

          data[id] = value;
        }
        return Promise.resolve(data as never);
      },
      set: async (data: SignalDataSet) => {
        for (const [type, values] of Object.entries(data)) {
          const bucket = (cache[type] ??= {});
          for (const [id, value] of Object.entries(values as Record<string, unknown>)) {
            if (value === null || value === undefined) {
              delete bucket[id];
            } else {
              bucket[id] = value;
            }
          }
        }
        await saveKeys(cache);
      },
      clear: async () => {
        for (const key of Object.keys(cache)) {
          delete cache[key];
        }
        await saveKeys(cache);
      },
    };
  }

  private encryptedEmptyKeys(): string {
    return encryptSecret(JSON.stringify({}), this.encryptionKey);
  }
}
