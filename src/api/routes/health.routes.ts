import type { FastifyInstance } from 'fastify';
import type { DatabaseClient } from '../../shared/db/prisma';
import { getSchemaGuardStatus } from '../../shared/db/schema-guard';
import type { WhatsappProvider } from '../../modules/whatsapp/whatsapp-provider.types';

export interface RedisHealthClient {
  ping(): Promise<string>;
  quit?: () => Promise<string>;
  disconnect?: () => void;
}

export interface HealthRoutesOptions {
  database: DatabaseClient;
  redis: RedisHealthClient;
  /** Provedor de WhatsApp — usado no diagnóstico público de sessões. */
  whatsappProvider?: WhatsappProvider | undefined;
  /** Contas com sessão ativa no processo (diagnóstico). */
  whatsappAccountIds?: (() => string[]) | undefined;
}

async function checkDatabase(database: DatabaseClient): Promise<'up' | 'down'> {
  try {
    await database.$queryRaw`SELECT 1`;
    return 'up';
  } catch {
    return 'down';
  }
}

async function checkRedis(redis: RedisHealthClient): Promise<'up' | 'down'> {
  try {
    const response = await redis.ping();
    return response === 'PONG' ? 'up' : 'down';
  } catch {
    return 'down';
  }
}

/**
 * Resumo das sessões de WhatsApp ativas no processo.
 *
 * Tudo mascarado (sem telefone, sem nome): serve para diagnosticar
 * "o QR Code foi lido?" sem depender do painel.
 */
function summarizeSessions(
  provider: WhatsappProvider | undefined,
  accountIds: (() => string[]) | undefined,
): unknown[] {
  const ids = accountIds?.() ?? [];
  if (!provider || ids.length === 0) return [];

  return ids.slice(0, 20).map((accountId) => {
    const state = provider.getState(accountId);

    return {
      account: `${accountId.slice(0, 8)}…`,
      status: state.status,
      registered: state.registered,
      socketOpen: state.socketOpen,
      hasQr: Boolean(state.qr),
      qrGeneratedAt: state.qrGeneratedAt,
      lastDisconnect: state.lastDisconnect,
      error: state.error,
      events: (state.events ?? []).slice(-8).map((event) => ({
        at: event.at,
        event: event.event,
        detail: event.detail,
      })),
    };
  });
}

export function registerHealthRoutes(app: FastifyInstance, options: HealthRoutesOptions): void {
  app.get('/health', async (_request, reply) => {
    const [database, redis] = await Promise.all([
      checkDatabase(options.database),
      checkRedis(options.redis),
    ]);
    // A API é considerada saudável enquanto o banco estiver up.
    // Redis offline deixa o serviço "degraded" mas ainda operacional (200).
    const healthy = database === 'up';
    const status = healthy ? (redis === 'up' ? 'ok' : 'degraded') : 'down';

    return reply.code(healthy ? 200 : 503).send({
      status,
      database,
      redis,
      // Commit implantado (Render) — ajuda a conferir qual versão está no ar.
      version: process.env.RENDER_GIT_COMMIT ?? null,
      // Diagnóstico do schema (tabelas criadas no startup).
      schema: getSchemaGuardStatus(),
      // Provedor de WhatsApp em uso (baileys ou evolution).
      whatsappProvider: options.whatsappProvider?.name ?? null,
      // O WhatsApp recusa o login quando o servidor está em IP de datacenter:
      // sem proxy residencial a sessão cai logo depois do pareamento.
      whatsappProxy: Boolean(process.env.WHATSAPP_PROXY_URL),
      // Diagnóstico das sessões de WhatsApp ativas (mascarado).
      whatsapp: summarizeSessions(options.whatsappProvider, options.whatsappAccountIds),
      timestamp: new Date().toISOString(),
    });
  });
}
