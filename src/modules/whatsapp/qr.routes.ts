import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../shared/http/app-error';
import { parseInput } from '../../shared/http/validation';
import type { WhatsappProvider } from './whatsapp-provider.types';

export interface WhatsappQrRoutesOptions {
  /** Provedor ativo (Baileys ou Evolution). */
  provider: WhatsappProvider;
  /** Provedor alternativo, apenas para informar a UI quando está disponível. */
  fallbackProvider?: WhatsappProvider | undefined;
}

const pairBodySchema = z.object({
  phone: z
    .string()
    .trim()
    .min(8, 'Informe o número com DDD e código do país.')
    .max(24, 'Número inválido.'),
});

function toFriendlyError(error: unknown): string {
  if (error instanceof AppError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'Não foi possível iniciar a sessão do WhatsApp.';
}

export function registerWhatsappQrRoutes(
  app: FastifyInstance,
  options: WhatsappQrRoutesOptions,
): void {
  const { provider, fallbackProvider } = options;

  const describe = (accountId: string) => ({
    ...provider.getState(accountId),
    provider: provider.name,
    providerAvailable: provider.isAvailable(),
    fallbackAvailable: fallbackProvider?.isAvailable() ?? false,
  });

  app.get('/whatsapp/qr', { preHandler: app.authenticate }, async (request) => {
    const accountId = request.authContext!.accountId;
    await provider.refresh(accountId).catch(() => undefined);
    return { data: describe(accountId) };
  });

  app.post('/whatsapp/qr/start', { preHandler: app.authenticate }, async (request) => {
    try {
      const state = await provider.start(request.authContext!.accountId);
      return { data: { ...state, provider: provider.name, providerAvailable: provider.isAvailable() } };
    } catch (error) {
      app.log.error({ err: error }, 'Falha ao iniciar a sessão do WhatsApp');
      throw new AppError(
        500,
        'WHATSAPP_QR_START_FAILED',
        toFriendlyError(error),
      );
    }
  });

  app.post('/whatsapp/qr/refresh', { preHandler: app.authenticate }, async (request) => {
    try {
      const state = await provider.start(request.authContext!.accountId, { force: true });
      return { data: { ...state, provider: provider.name, providerAvailable: provider.isAvailable() } };
    } catch (error) {
      app.log.error({ err: error }, 'Falha ao renovar a sessão do WhatsApp');
      throw new AppError(
        500,
        'WHATSAPP_QR_REFRESH_FAILED',
        toFriendlyError(error),
      );
    }
  });

  /**
   * Código de pareamento de 8 dígitos — alternativa ao QR Code para quem não
   * consegue usar a câmera do celular.
   */
  app.post('/whatsapp/qr/pair', { preHandler: app.authenticate }, async (request) => {
    try {
      const input = parseInput(pairBodySchema, request.body);
      const state = await provider.pair(request.authContext!.accountId, input.phone);
      return { data: { ...state, provider: provider.name, providerAvailable: provider.isAvailable() } };
    } catch (error) {
      app.log.error({ err: error }, 'Falha ao gerar o código de pareamento');
      throw error instanceof AppError
        ? error
        : new AppError(500, 'WHATSAPP_PAIR_FAILED', toFriendlyError(error));
    }
  });

  app.post(
    '/whatsapp/qr/disconnect',
    { preHandler: app.requireRoles(['OWNER', 'ADMIN']) },
    async (request) => {
      await provider.disconnect(request.authContext!.accountId);
      return { data: describe(request.authContext!.accountId) };
    },
  );
}
