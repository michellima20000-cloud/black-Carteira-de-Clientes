import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseClient } from '../../../shared/db/prisma';
import { AppError } from '../../../shared/http/app-error';
import { TenantStore } from '../../../shared/db/tenant-store';
import { emptyQrSessionState } from '../qr-session.manager';
import type {
  QrSessionState,
  WhatsappProvider,
} from '../whatsapp-provider.types';
import {
  EvolutionApiError,
  evolutionRequest,
  isAlreadyLoggedInError,
  unwrap,
} from './evolution.client';
import type { EvolutionConfig } from './evolution.config';
import { EvolutionInstanceStore, type EvolutionInstanceRow } from './evolution-instance.store';

/**
 * Eventos que a instância assina no gateway. `MESSAGE` traz as mensagens
 * inbound (webhook), `CONNECTION`/`QRCODE` avisam sobre o pareamento.
 */
const SUBSCRIBED_EVENTS = [
  'MESSAGE',
  'SEND_MESSAGE',
  'READ_RECEIPT',
  'CONNECTION',
  'QRCODE',
] as const;

/** Tempo que o QR Code é reaproveitado antes de ser buscado de novo no gateway. */
const QR_CACHE_MS = 15_000;

export interface EvolutionSessionManagerOptions {
  database: DatabaseClient;
  encryptionKey: string;
  config: EvolutionConfig | null;
  logger?: {
    info: (payload: unknown, message?: string) => void;
    warn: (payload: unknown, message?: string) => void;
    error: (payload: unknown, message?: string) => void;
  };
}

function toDigits(phone: string): string {
  return phone.replace(/\D/g, '');
}

function describeError(error: unknown): string {
  if (error instanceof AppError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'Não foi possível falar com o gateway do WhatsApp.';
}

/**
 * Provedor de WhatsApp baseado no gateway Evolution Go.
 *
 * Diferente do Baileys (socket dentro do backend), aqui o pareamento acontece
 * no gateway: o backend cria a instância, registra o webhook e lê o QR Code
 * por HTTP. É a mesma arquitetura usada pelo projeto `zap-crm-br`.
 */
export class EvolutionSessionManager implements WhatsappProvider {
  readonly name = 'evolution' as const;

  private readonly states = new Map<string, QrSessionState>();
  private readonly qrCache = new Map<string, { qr: string; fetchedAt: number }>();
  private readonly store: EvolutionInstanceStore;
  private readonly config: EvolutionConfig | null;
  private readonly database: DatabaseClient;
  private readonly logger: EvolutionSessionManagerOptions['logger'];

  constructor(options: EvolutionSessionManagerOptions) {
    this.database = options.database;
    this.config = options.config;
    this.logger = options.logger;
    this.store = new EvolutionInstanceStore(options.database, options.encryptionKey);
  }

  isAvailable(): boolean {
    return this.config !== null;
  }

  /** Contas com sessão ativa no processo (diagnóstico). */
  listAccountIds(): string[] {
    return [...this.states.keys()];
  }

  getState(accountId: string): QrSessionState {
    return this.states.get(accountId) ?? emptyQrSessionState();
  }

  /**
   * Cria (quando necessário) a instância no gateway, registra o webhook e
   * devolve o QR Code (ou o estado "já conectado").
   */
  async start(
    accountId: string,
    options: { force?: boolean } = {},
  ): Promise<QrSessionState> {
    const config = this.requireConfig();

    try {
      let row = await this.store.load(accountId);

      if (options.force && row) {
        // Gera um QR novo: derruba o pareamento anterior no gateway.
        await this.logoutRemote(config, row).catch(() => undefined);
        await this.deleteRemote(config, row).catch(() => undefined);
        await this.store.clear(accountId).catch(() => undefined);
        this.qrCache.delete(accountId);
        row = null;
      }

      if (!row) {
        row = await this.createInstance(accountId, config);
      }

      await this.connectInstance(config, row);

      const state = await this.refresh(accountId);
      return state;
    } catch (error) {
      const message = describeError(error);
      this.logger?.error({ err: error, accountId }, 'Falha ao iniciar a sessão Evolution');
      this.setState(accountId, {
        ...this.getState(accountId),
        status: 'ERROR',
        qr: null,
        error: message,
      });
      throw new AppError(500, 'WHATSAPP_QR_START_FAILED', message);
    }
  }

  /**
   * Código de pareamento de 8 dígitos (alternativa ao QR Code).
   * Equivale ao `/instance/pair` do `zap-crm-br`.
   */
  async pair(accountId: string, phone: string): Promise<QrSessionState> {
    const config = this.requireConfig();
    const digits = toDigits(phone);

    if (digits.length < 8 || digits.length > 15) {
      throw new AppError(
        400,
        'WHATSAPP_PAIR_INVALID_PHONE',
        'Informe o número do celular com DDD e código do país (só números).',
      );
    }

    const row = await this.store.load(accountId);
    if (!row) {
      throw new AppError(
        409,
        'WHATSAPP_EVOLUTION_NO_INSTANCE',
        'Gere o QR Code primeiro para criar a instância no gateway.',
      );
    }

    try {
      const data = unwrap(
        await evolutionRequest(config, '/instance/pair', {
          method: 'POST',
          key: row.instanceToken,
          body: { phone: digits, subscribe: [...SUBSCRIBED_EVENTS] },
        }),
      );

      const pairingCode =
        typeof data.pairingCode === 'string'
          ? data.pairingCode
          : typeof data.PairingCode === 'string'
            ? data.PairingCode
            : typeof data.code === 'string'
              ? data.code
              : null;

      if (!pairingCode) {
        throw new Error('O gateway não devolveu o código de pareamento.');
      }

      this.setState(accountId, {
        ...this.getState(accountId),
        status: 'AWAITING_SCAN',
        pairingCode,
        error: null,
      });

      return this.getState(accountId);
    } catch (error) {
      const message = describeError(error);
      this.logger?.error({ err: error, accountId }, 'Falha ao gerar o código de pareamento');
      throw new AppError(500, 'WHATSAPP_PAIR_FAILED', message);
    }
  }

  async disconnect(accountId: string): Promise<void> {
    const config = this.config;
    const row = await this.store.load(accountId).catch(() => null);

    if (config && row) {
      await this.logoutRemote(config, row).catch(() => undefined);
      await this.deleteRemote(config, row).catch(() => undefined);
    }

    await this.store.clear(accountId).catch(() => undefined);
    this.qrCache.delete(accountId);
    this.setState(accountId, emptyQrSessionState());
  }

  /** Envia uma mensagem pelo gateway. `false` quando não há instância pareada. */
  async sendMessage(accountId: string, toPhone: string, body: string): Promise<boolean> {
    const config = this.config;
    if (!config) return false;

    const row = await this.store.load(accountId).catch(() => null);
    if (!row) return false;

    try {
      await evolutionRequest(config, '/send/text', {
        method: 'POST',
        key: row.instanceToken,
        body: { number: toDigits(toPhone), text: body },
      });
      return true;
    } catch (error) {
      this.logger?.error(
        { err: error, accountId },
        'Falha ao enviar mensagem pelo gateway Evolution',
      );
      return false;
    }
  }

  /**
   * Atualiza o estado a partir do gateway: status da instância e, quando não
   * está conectada, o QR Code atual.
   */
  async refresh(accountId: string): Promise<QrSessionState> {
    const config = this.config;
    if (!config) return this.getState(accountId);

    const row = await this.store.load(accountId).catch(() => null);
    if (!row) {
      this.setState(accountId, emptyQrSessionState());
      return this.getState(accountId);
    }

    try {
      const status = await this.fetchStatus(config, row);

      if (status.connected && status.loggedIn) {
        this.qrCache.delete(accountId);
        await this.store
          .updateStatus(accountId, 'CONNECTED', status.phoneNumber)
          .catch(() => undefined);

        this.setState(accountId, {
          ...this.getState(accountId),
          status: 'CONNECTED',
          qr: null,
          pairingCode: null,
          phoneNumber: status.phoneNumber ?? this.getState(accountId).phoneNumber,
          registered: true,
          socketOpen: true,
          error: null,
        });

        return this.getState(accountId);
      }

      const qr = await this.fetchQr(config, row, accountId);

      this.setState(accountId, {
        ...this.getState(accountId),
        status: qr ? 'AWAITING_SCAN' : 'CONNECTING',
        qr,
        qrGeneratedAt: qr ? new Date().toISOString() : this.getState(accountId).qrGeneratedAt,
        error: null,
      });

      return this.getState(accountId);
    } catch (error) {
      const message = describeError(error);
      this.logger?.warn({ err: error, accountId }, 'Falha ao consultar o gateway Evolution');

      this.setState(accountId, {
        ...this.getState(accountId),
        status: 'DISCONNECTED',
        socketOpen: false,
        lastDisconnect: {
          code: null,
          reason: message,
          at: new Date().toISOString(),
        },
        error: message,
      });

      return this.getState(accountId);
    }
  }

  /** Registra uma mensagem recebida pelo webhook do gateway. */
  async handleInbound(
    accountId: string,
    payload: { fromPhone: string; body: string; externalId?: string | undefined },
  ): Promise<void> {
    await new TenantStore(this.database, accountId).receiveInboundMessage({
      fromPhone: payload.fromPhone,
      body: payload.body,
      externalId: payload.externalId,
      provider: 'WHATSAPP_WEB',
    });
  }

  /** Descobre a conta dona de um webhook (o segredo identifica a instância). */
  async findAccountByWebhookSecret(secret: string): Promise<{ accountId: string } | null> {
    return this.store.findByWebhookSecret(secret);
  }

  // ------------------------------------------------------------------
  // Internos
  // ------------------------------------------------------------------

  private requireConfig(): EvolutionConfig {
    if (!this.config) {
      throw new AppError(
        503,
        'WHATSAPP_EVOLUTION_NOT_CONFIGURED',
        'O gateway Evolution não está configurado neste ambiente (EVOLUTION_API_URL / EVOLUTION_GLOBAL_API_KEY).',
      );
    }
    return this.config;
  }

  private async createInstance(
    accountId: string,
    config: EvolutionConfig,
  ): Promise<EvolutionInstanceRow> {
    if (!config.webhookPublicUrl) {
      throw new AppError(
        503,
        'WHATSAPP_EVOLUTION_NO_WEBHOOK_URL',
        'Defina EVOLUTION_WEBHOOK_PUBLIC_URL (ou API_BASE_URL) para registrar o webhook do gateway.',
      );
    }

    const instanceToken = randomUUID();
    const webhookSecret = randomBytes(32).toString('hex');
    const remoteInstanceName = `${config.instancePrefix}-${accountId.replace(/-/g, '').slice(0, 12)}`;

    const created = unwrap(
      await evolutionRequest(config, '/instance/create', {
        method: 'POST',
        key: config.globalApiKey,
        body: { name: remoteInstanceName, token: instanceToken },
      }),
    );

    const remoteInstanceId =
      typeof created.id === 'string'
        ? created.id
        : typeof created.instanceId === 'string'
          ? created.instanceId
          : typeof created.Id === 'string'
            ? created.Id
            : remoteInstanceName;

    const row: EvolutionInstanceRow = {
      accountId,
      remoteInstanceId,
      remoteInstanceName,
      instanceToken,
      webhookSecret,
      status: 'PENDING',
      phoneNumber: null,
    };

    try {
      await this.store.save({
        accountId,
        remoteInstanceId,
        remoteInstanceName,
        instanceToken,
        webhookSecret,
        status: 'PENDING',
        phoneNumber: null,
      });
    } catch (error) {
      // A instância foi criada no gateway mas não ficou utilizável aqui
      // (sem o token guardado, nenhuma chamada futura funciona): apaga a
      // instância órfã para não deixar lixo no gateway.
      await this.deleteRemote(config, row).catch(() => undefined);
      throw error;
    }

    return row;
  }

  /** Registra o webhook e os eventos na instância (idempotente). */
  private async connectInstance(
    config: EvolutionConfig,
    row: EvolutionInstanceRow,
  ): Promise<void> {
    if (!config.webhookPublicUrl) {
      throw new AppError(
        503,
        'WHATSAPP_EVOLUTION_NO_WEBHOOK_URL',
        'Defina EVOLUTION_WEBHOOK_PUBLIC_URL (ou API_BASE_URL) para registrar o webhook do gateway.',
      );
    }

    const webhookUrl = `${config.webhookPublicUrl.replace(/\/+$/, '')}/whatsapp/evolution/webhook/${row.webhookSecret}`;

    await evolutionRequest(config, '/instance/connect', {
      method: 'POST',
      key: row.instanceToken,
      body: {
        immediate: true,
        subscribe: [...SUBSCRIBED_EVENTS],
        webhookUrl,
      },
    });
  }

  private async fetchStatus(
    config: EvolutionConfig,
    row: EvolutionInstanceRow,
  ): Promise<{ connected: boolean; loggedIn: boolean; phoneNumber: string | null }> {
    const data = unwrap(
      await evolutionRequest(config, '/instance/status', {
        method: 'GET',
        key: row.instanceToken,
      }),
    );

    const connected = data.connected === true || data.Connected === true;
    const loggedIn = data.loggedIn === true || data.LoggedIn === true;

    const rawNumber =
      typeof data.number === 'string'
        ? data.number
        : typeof data.phoneNumber === 'string'
          ? data.phoneNumber
          : typeof data.jid === 'string'
            ? data.jid
            : typeof data.Jid === 'string'
              ? data.Jid
              : null;

    return {
      connected,
      loggedIn,
      phoneNumber: rawNumber ? toDigits(rawNumber) || null : null,
    };
  }

  /** Lê o QR Code no gateway (com cache curto — cada leitura custa ~3s). */
  private async fetchQr(
    config: EvolutionConfig,
    row: EvolutionInstanceRow,
    accountId: string,
  ): Promise<string | null> {
    const cached = this.qrCache.get(accountId);
    if (cached && Date.now() - cached.fetchedAt < QR_CACHE_MS) {
      return cached.qr;
    }

    try {
      const data = unwrap(
        await evolutionRequest(config, '/instance/qr', {
          method: 'GET',
          key: row.instanceToken,
        }),
      );

      const qrcode =
        typeof data.qrcode === 'string'
          ? data.qrcode
          : typeof data.Qrcode === 'string'
            ? data.Qrcode
            : typeof data.qrCode === 'string'
              ? data.qrCode
              : null;

      if (qrcode) {
        this.qrCache.set(accountId, { qr: qrcode, fetchedAt: Date.now() });
      }

      return qrcode;
    } catch (error) {
      if (isAlreadyLoggedInError(error)) {
        this.qrCache.delete(accountId);
        return null;
      }

      // Evolution Go também expõe o QR por path param.
      if (error instanceof EvolutionApiError && error.status === 404) {
        const data = unwrap(
          await evolutionRequest(
            config,
            `/instance/${encodeURIComponent(row.remoteInstanceName)}/qrcode`,
            { method: 'GET', key: row.instanceToken },
          ),
        );

        const qrcode =
          typeof data.qrcode === 'string'
            ? data.qrcode
            : typeof data.Qrcode === 'string'
              ? data.Qrcode
              : typeof data.code === 'string'
                ? data.code
                : null;

        if (qrcode) {
          this.qrCache.set(accountId, { qr: qrcode, fetchedAt: Date.now() });
        }

        return qrcode;
      }

      throw error;
    }
  }

  private async logoutRemote(config: EvolutionConfig, row: EvolutionInstanceRow): Promise<void> {
    await evolutionRequest(config, '/instance/logout', {
      method: 'POST',
      key: row.instanceToken,
    });
  }

  private async deleteRemote(config: EvolutionConfig, row: EvolutionInstanceRow): Promise<void> {
    await evolutionRequest(config, `/instance/delete/${encodeURIComponent(row.remoteInstanceId)}`, {
      method: 'DELETE',
      key: config.globalApiKey,
    });
  }

  private setState(accountId: string, state: QrSessionState): void {
    this.states.set(accountId, { ...state, updatedAt: new Date().toISOString() });
  }
}
