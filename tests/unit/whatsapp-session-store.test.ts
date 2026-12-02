import { describe, expect, it } from 'vitest';
import {
  isUsableBaileysCreds,
  WhatsappSessionStore,
} from '../../src/modules/whatsapp/qr-session.store';
import type { DatabaseClient } from '../../src/shared/db/prisma';
import { encryptSecret } from '../../src/shared/security/secret-box';

/**
 * Regressão: credenciais vazias (`{}`) gravadas no banco faziam o Baileys
 * morrer no handshake com "Cannot read properties of undefined (reading
 * 'public')" — e a sessão ficava em loop de queda.
 */
const ENCRYPTION_KEY = 'encryption-key-for-tests-with-at-least-16-characters';

function fakeDatabase(row: Record<string, unknown> | null) {
  const calls = {
    upsert: [] as unknown[],
    updateMany: [] as unknown[],
  };

  const database = {
    whatsappSession: {
      findUnique: () => Promise.resolve(row),
      upsert: (args: unknown) => {
        calls.upsert.push(args);
        return Promise.resolve(row);
      },
      updateMany: (args: unknown) => {
        calls.updateMany.push(args);
        return Promise.resolve({ count: 1 });
      },
      deleteMany: () => Promise.resolve({ count: 1 }),
    },
  } as unknown as DatabaseClient;

  return { database, calls };
}

describe('validação de credenciais do Baileys', () => {
  it('recusa credenciais vazias ou incompletas', () => {
    expect(isUsableBaileysCreds(null)).toBe(false);
    expect(isUsableBaileysCreds({})).toBe(false);
    expect(isUsableBaileysCreds({ noiseKey: { private: 'a' } })).toBe(false);
    expect(isUsableBaileysCreds({ noiseKey: { private: 'a', public: 'b' } })).toBe(false);
  });

  it('aceita credenciais completas', () => {
    expect(
      isUsableBaileysCreds({
        noiseKey: { private: 'a', public: 'b' },
        signedIdentityKey: { private: 'c', public: 'd' },
      }),
    ).toBe(true);
  });
});

describe('persistência da sessão', () => {
  it('saveKeys e updateStatus nunca criam a linha da sessão', async () => {
    const { database, calls } = fakeDatabase(null);
    const store = new WhatsappSessionStore(database, ENCRYPTION_KEY);

    await store.saveKeys('conta-1', { 'app-state-sync-key': { x: 1 } });
    await store.updateStatus('conta-1', 'CONNECTED', '5511999999999');

    // Criar a linha aqui gravaria credenciais vazias — o bug que quebrava o
    // handshake na sessão seguinte.
    expect(calls.upsert).toHaveLength(0);
    expect(calls.updateMany).toHaveLength(2);
  });

  it('saveCredentials cria a linha com as credenciais reais', async () => {
    const { database, calls } = fakeDatabase(null);
    const store = new WhatsappSessionStore(database, ENCRYPTION_KEY);

    await store.saveCredentials('conta-1', {
      noiseKey: { private: 'a', public: 'b' },
      signedIdentityKey: { private: 'c', public: 'd' },
    } as never);

    expect(calls.upsert).toHaveLength(1);
    expect(calls.updateMany).toHaveLength(0);
  });

  it('devolve credenciais nulas quando o registro está incompleto', async () => {
    const { database } = fakeDatabase({
      accountId: 'conta-1',
      status: 'CONNECTED',
      phoneNumber: '5511999999999',
      // `{}` é o que o registro guarda quando a linha nasce por uma gravação
      // de chaves/status.
      creds: encryptSecret(JSON.stringify({}), ENCRYPTION_KEY),
      keys: encryptSecret(JSON.stringify({}), ENCRYPTION_KEY),
    });

    const store = new WhatsappSessionStore(database, ENCRYPTION_KEY);
    const row = await store.load('conta-1');

    // Credenciais inválidas nunca podem voltar como se fossem utilizáveis —
    // o Baileys quebraria no handshake.
    expect(row).not.toBeNull();
    expect(row?.creds).toBeNull();
  });
});
