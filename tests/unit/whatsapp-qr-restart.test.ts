import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WhatsappSessionManager } from '../../src/modules/whatsapp/qr-session.manager';
import { isPairedBaileysCreds } from '../../src/modules/whatsapp/qr-session.store';
import type { DatabaseClient } from '../../src/shared/db/prisma';

/**
 * Regressão do laço infinito de QR Code.
 *
 * O WhatsApp responde ao pareamento (QR Code) com um `pair-success` e, em
 * seguida, com o erro 515 ("Stream Errored - restart required") — que é o
 * passo normal do Baileys: o socket precisa ser reaberto com as credenciais
 * já atualizadas para fazer LOGIN em vez de pedir um QR Code novo.
 *
 * O código tratava esse 515 como "pareamento não concluído" (porque o
 * Baileys não marca `creds.registered = true` no fluxo de QR), apagava as
 * credenciais e devolvia o usuário para a tela de QR Code.
 */

const ENCRYPTION_KEY = 'encryption-key-for-tests-with-at-least-16-characters';

const harness = vi.hoisted(() => ({
  sockets: [] as unknown[],
  makeSocketCalls: [] as unknown[],
}));

vi.mock('@whiskeysockets/baileys', async () => {
  const { EventEmitter } = await import('node:events');

  const makeWASocket = (config: {
    auth: { creds: Record<string, unknown>; keys: unknown };
  }) => {
    const socket: {
      ev: InstanceType<typeof EventEmitter>;
      authState: { creds: Record<string, unknown>; keys: unknown };
      ws: { isOpen: boolean };
      user: { id: string } | undefined;
      end: () => void;
      logout: () => Promise<void>;
      sendMessage: () => Promise<void>;
      requestPairingCode: () => Promise<string>;
    } = {
      ev: new EventEmitter(),
      authState: { creds: config.auth.creds, keys: config.auth.keys },
      ws: { isOpen: true },
      user: undefined,
      end: () => undefined,
      logout: () => Promise.resolve(),
      sendMessage: () => Promise.resolve(),
      requestPairingCode: () => Promise.resolve('ABCD1234'),
    };

    // O Baileys avisa o encerramento com um `connection.update` de close.
    const emitClose = (statusCode?: number) => {
      socket.ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: statusCode
          ? { error: { output: { statusCode }, message: 'Intentional Logout' } }
          : { error: undefined, date: new Date() },
      });
    };

    socket.end = () => emitClose();
    socket.logout = () => {
      emitClose(401);
      return Promise.resolve();
    };

    harness.sockets.push(socket);
    harness.makeSocketCalls.push(config);

    return socket;
  };

  return {
    DisconnectReason: {
      connectionClosed: 428,
      connectionLost: 408,
      connectionReplaced: 440,
      timedOut: 408,
      loggedOut: 401,
      badSession: 500,
      restartRequired: 515,
      multideviceMismatch: 411,
      forbidden: 403,
      unavailableService: 503,
    },
    initAuthCreds: () => ({
      noiseKey: { private: Buffer.from('noise-private'), public: Buffer.from('noise-public') },
      signedIdentityKey: {
        private: Buffer.from('identity-private'),
        public: Buffer.from('identity-public'),
      },
      advSecretKey: 'adv-secret',
      registered: false,
      accountSettings: { unarchiveChats: false },
      accountSyncCounter: 0,
      firstUnuploadedPreKeyId: 1,
      nextPreKeyId: 1,
      processedHistoryMessages: [],
      signalIdentities: [],
    }),
    makeWASocket,
    fetchLatestBaileysVersion: () =>
      Promise.resolve({
        version: [2, 3000, 1029133823],
        isLatest: true,
      }),
    Browsers: { ubuntu: (browser: string) => ['Ubuntu', browser] },
    proto: {
      Message: {
        AppStateSyncKeyData: { fromObject: (value: unknown) => value },
      },
    },
  };
});

interface FakeRow {
  accountId: string;
  status: string;
  phoneNumber?: string | null;
  creds: string;
  keys: string;
}

function fakeDatabase() {
  const rows = new Map<string, FakeRow>();
  const calls = { upsert: 0, updateMany: 0, deleteMany: 0 };

  const database = {
    whatsappSession: {
      findFirst: () => Promise.resolve({ accountId: 'conta-1' }),
      findUnique: ({ where }: { where: { accountId: string } }) =>
        Promise.resolve(rows.get(where.accountId) ?? null),
      findMany: () => Promise.resolve([]),
      upsert: ({
        where,
        create,
        update,
      }: {
        where: { accountId: string };
        create: FakeRow;
        update: Partial<FakeRow>;
      }) => {
        calls.upsert += 1;
        const existing = rows.get(where.accountId);
        const next: FakeRow = { ...(existing ?? create), ...(existing ? update : {}) };
        rows.set(where.accountId, next);
        return Promise.resolve(next);
      },
      updateMany: ({
        where,
        data,
      }: {
        where: { accountId: string };
        data: Partial<FakeRow>;
      }) => {
        calls.updateMany += 1;
        const existing = rows.get(where.accountId);
        if (existing) {
          rows.set(where.accountId, { ...existing, ...data });
          return Promise.resolve({ count: 1 });
        }
        return Promise.resolve({ count: 0 });
      },
      deleteMany: ({ where }: { where: { accountId: string } }) => {
        calls.deleteMany += 1;
        rows.delete(where.accountId);
        return Promise.resolve({ count: 1 });
      },
    },
  } as unknown as DatabaseClient;

  return { database, rows, calls };
}

type FakeSocket = {
  ev: { emit: (event: string, payload: unknown) => boolean };
  authState: { creds: Record<string, unknown> };
  ws: { isOpen: boolean };
};

/** Reproduz o que o Baileys faz ao receber o `pair-success`. */
function simulatePairSuccess(socket: FakeSocket): void {
  Object.assign(socket.authState.creds, {
    me: { id: '5511999999999@s.whatsapp.net', name: 'Carteira' },
    account: { accountSignatureKey: Buffer.from('signature') },
    signalIdentities: [{ identifier: 'identidade' }],
    platform: 'web',
  });

  socket.ev.emit('creds.update', socket.authState.creds);
}

/** Reproduz o 515 que o WhatsApp envia logo depois do pareamento. */
function simulateRestartRequired(socket: FakeSocket): void {
  socket.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: {
      error: {
        output: { statusCode: 515 },
        message: 'Stream Errored (restart required)',
      },
    },
  });
}

describe('detecção de pareamento concluído', () => {
  it('aceita as credenciais gravadas pelo pair-success', () => {
    expect(
      isPairedBaileysCreds({
        me: { id: '5511999999999@s.whatsapp.net' },
        account: { accountSignatureKey: 'x' },
        signalIdentities: [{ identifier: 'y' }],
      }),
    ).toBe(true);
  });

  it('recusa credenciais de um pareamento que ainda não foi confirmado', () => {
    expect(isPairedBaileysCreds(null)).toBe(false);
    expect(isPairedBaileysCreds({})).toBe(false);
    // No fluxo do código de pareamento o `me` é definido antes da confirmação.
    expect(isPairedBaileysCreds({ me: { id: '5511999999999@s.whatsapp.net' } })).toBe(false);
  });
});

describe('reinício do socket depois do pareamento', () => {
  beforeEach(() => {
    harness.sockets.length = 0;
    harness.makeSocketCalls.length = 0;
    vi.useFakeTimers();
  });

  it('mantém o pareamento e reabre o socket com as credenciais atualizadas', async () => {
    const { database, rows, calls } = fakeDatabase();
    const manager = new WhatsappSessionManager({ database, encryptionKey: ENCRYPTION_KEY });

    await manager.start('conta-1');
    const socket = harness.sockets[0] as FakeSocket;

    simulatePairSuccess(socket);
    await vi.advanceTimersByTimeAsync(0);

    // O pareamento foi confirmado: o estado já sabe disso.
    expect(manager.getState('conta-1').registered).toBe(true);
    expect(manager.getState('conta-1').phoneNumber).toBe('5511999999999');

    simulateRestartRequired(socket);

    const state = manager.getState('conta-1');
    // O 515 pós-pareamento NÃO é erro: é o reinício esperado do socket.
    expect(state.status).toBe('CONNECTING');
    expect(state.error).toBeNull();
    expect(state.lastDisconnect?.code).toBe(515);

    // E, principalmente, as credenciais NÃO podem ser apagadas.
    expect(calls.deleteMany).toBe(0);
    expect(rows.has('conta-1')).toBe(true);

    await vi.advanceTimersByTimeAsync(1_500);

    // O socket foi reaberto com as credenciais do pareamento — o Baileys faz
    // LOGIN com elas em vez de gerar um QR Code novo.
    expect(harness.makeSocketCalls).toHaveLength(2);
    const reopened = harness.makeSocketCalls[1] as {
      auth: { creds: { me?: { id?: string } } };
    };
    expect(reopened.auth.creds.me?.id).toBe('5511999999999@s.whatsapp.net');
    expect(manager.getState('conta-1').registered).toBe(true);

    vi.useRealTimers();
  });

  it('descarta a sessão quando o 515 chega sem pareamento confirmado', async () => {
    const { database, rows, calls } = fakeDatabase();
    const manager = new WhatsappSessionManager({ database, encryptionKey: ENCRYPTION_KEY });

    await manager.start('conta-1');
    const socket = harness.sockets[0] as FakeSocket;

    simulateRestartRequired(socket);

    const state = manager.getState('conta-1');
    expect(state.status).toBe('ERROR');
    expect(calls.deleteMany).toBe(1);
    expect(rows.has('conta-1')).toBe(false);

    vi.useRealTimers();
  });

  it('não entra em laço de reconexão ao gerar um QR Code novo', async () => {
    const { database } = fakeDatabase();
    const manager = new WhatsappSessionManager({ database, encryptionKey: ENCRYPTION_KEY });

    await manager.start('conta-1');
    expect(harness.makeSocketCalls).toHaveLength(1);

    // "Gerar novo QR Code": o socket vivo é encerrado de propósito.
    await manager.start('conta-1', { force: true });
    expect(harness.makeSocketCalls).toHaveLength(2);

    // O encerramento intencional não pode virar queda: se voltasse, cada
    // socket novo derrubaria o anterior num laço de 5 em 5 segundos e o QR
    // Code nunca ficaria estável para ser escaneado.
    await vi.advanceTimersByTimeAsync(30_000);

    expect(harness.makeSocketCalls).toHaveLength(2);
    expect(manager.getState('conta-1').status).toBe('CONNECTING');

    vi.useRealTimers();
  });
});
