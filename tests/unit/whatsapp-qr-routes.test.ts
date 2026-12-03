import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/api/app';
import { TokenService } from '../../src/modules/auth/token.service';
import type { AppConfig } from '../../src/shared/config/env';
import type { DatabaseClient } from '../../src/shared/db/prisma';

/**
 * Contrato HTTP da conexão por QR Code.
 *
 * O provedor (Baileys ou gateway Evolution) é escolhido no servidor, mas a
 * API é a mesma — por isso os testes validem o contrato, não o driver.
 */
function testConfig(): AppConfig {
  return {
    nodeEnv: 'test',
    host: '127.0.0.1',
    port: 3000,
    logLevel: 'silent',
    databaseUrl: 'postgresql://localhost:5432/teste',
    redisUrl: 'redis://localhost:6379',
    jwt: {
      accessSecret: 'access-secret-for-tests-with-at-least-32-characters',
      refreshSecret: 'refresh-secret-for-tests-with-at-least-32-characters',
      issuer: 'black-carteira-test',
      audience: 'black-carteira-panel-test',
      accessTtlSeconds: 900,
      refreshTtlDays: 7,
    },
    encryptionKey: 'encryption-key-for-tests-with-at-least-16-characters',
    corsOrigins: ['http://localhost:5173'],
    cookie: {
      name: 'refresh_token',
      secure: false,
      sameSite: 'lax',
      domain: undefined,
    },
    rateLimit: { max: 1_000, timeWindow: '1 minute' },
    loginRateLimit: { max: 100, timeWindow: '1 minute' },
    apiBaseUrl: 'http://localhost:3000',
    whatsapp: {
      provider: 'baileys',

      proxyUrl: undefined,
      evolutionApiUrl: undefined,
      evolutionGlobalApiKey: undefined,
      evolutionInstancePrefix: 'crm',
      evolutionWebhookPublicUrl: undefined,
      evolutionRequestTimeoutMs: 15_000,
    },
  };
}

const database = {
  $executeRawUnsafe: () => Promise.resolve(0),
  $queryRawUnsafe: () => Promise.resolve([]),
  user: { findUnique: () => Promise.resolve(null) },
  whatsappSession: {
    findFirst: () => Promise.resolve(null),
    findMany: () => Promise.resolve([]),
    findUnique: () => Promise.resolve(null),
  },
  evolutionInstance: {
    findFirst: () => Promise.resolve(null),
    findMany: () => Promise.resolve([]),
    findUnique: () => Promise.resolve(null),
  },
} as unknown as DatabaseClient;

const redis = { ping: () => Promise.resolve('PONG') };

async function accessToken(): Promise<string> {
  const config = testConfig();
  const tokens = new TokenService({
    issuer: config.jwt.issuer,
    audience: config.jwt.audience,
    accessSecret: config.jwt.accessSecret,
    refreshSecret: config.jwt.refreshSecret,
    accessTtlSeconds: config.jwt.accessTtlSeconds,
    refreshTtlDays: config.jwt.refreshTtlDays,
  });

  return tokens.issueAccessToken(
    '123e4567-e89b-12d3-a456-426614174000',
    '987e4567-e89b-12d3-a456-426614174000',
    'OWNER',
  );
}

describe('rotas de QR Code do WhatsApp', () => {
  it('devolve o estado da sessão com o provedor ativo', async () => {
    const app = await buildApp({ config: testConfig(), database, redis, logger: false });
    await app.ready();

    try {
      const response = await app.inject({
        method: 'GET',
        url: '/whatsapp/qr',
        headers: { authorization: `Bearer ${await accessToken()}` },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data.status).toBe('IDLE');
      expect(body.data.provider).toBe('baileys');
      expect(body.data.providerAvailable).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('exige autenticação', async () => {
    const app = await buildApp({ config: testConfig(), database, redis, logger: false });
    await app.ready();

    try {
      const response = await app.inject({ method: 'GET', url: '/whatsapp/qr' });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('recusa número inválido no código de pareamento', async () => {
    const app = await buildApp({ config: testConfig(), database, redis, logger: false });
    await app.ready();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/whatsapp/qr/pair',
        headers: { authorization: `Bearer ${await accessToken()}` },
        payload: { phone: '123' },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('VALIDATION_ERROR');
    } finally {
      await app.close();
    }
  });
});
