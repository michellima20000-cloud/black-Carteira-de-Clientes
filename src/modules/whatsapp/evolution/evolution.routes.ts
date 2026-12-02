import type { FastifyInstance } from 'fastify';
import { AppError } from '../../../shared/http/app-error';
import { normalizeEvolutionWebhook } from './evolution-payload';
import type { EvolutionSessionManager } from './evolution-session.manager';

export interface EvolutionRoutesOptions {
  manager: EvolutionSessionManager;
}

/**
 * Webhook do gateway Evolution Go.
 *
 * A URL já carrega o segredo da instância (`/whatsapp/evolution/webhook/:secret`),
 * que é o mesmo segredo registrado no `connect` — é ele que identifica a
 * conta, sem depender de autenticação.
 */
export function registerEvolutionRoutes(
  app: FastifyInstance,
  options: EvolutionRoutesOptions,
): void {
  const { manager } = options;

  app.post('/whatsapp/evolution/webhook/:secret', async (request, reply) => {
    const params = request.params as { secret?: string };
    const secret = params.secret ?? '';

    const owner = await manager.findAccountByWebhookSecret(secret);
    if (!owner) {
      throw new AppError(404, 'WHATSAPP_EVOLUTION_WEBHOOK_NOT_FOUND', 'Webhook desconhecido.');
    }

    const messages = normalizeEvolutionWebhook(request.body);

    for (const message of messages) {
      try {
        await manager.handleInbound(owner.accountId, message);
      } catch (error) {
        app.log.error({ err: error, accountId: owner.accountId }, 'Falha ao registrar mensagem inbound');
      }
    }

    return reply.code(200).send({ status: 'received', count: messages.length });
  });
}
