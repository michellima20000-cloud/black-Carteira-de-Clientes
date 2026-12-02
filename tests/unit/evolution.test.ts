import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EvolutionApiError,
  evolutionRequest,
  isAlreadyLoggedInError,
  unwrap,
} from '../../src/modules/whatsapp/evolution/evolution.client';
import { readEvolutionConfig } from '../../src/modules/whatsapp/evolution/evolution.config';
import {
  normalizeEvolutionWebhook,
  phoneFromJid,
} from '../../src/modules/whatsapp/evolution/evolution-payload';

const config = {
  apiUrl: 'https://evo.example.com',
  globalApiKey: 'global-key',
  instancePrefix: 'crm',
  webhookPublicUrl: 'https://api.example.com',
  requestTimeoutMs: 5_000,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('cliente Evolution', () => {
  it('desembrulha os três formatos de sucesso', () => {
    expect(unwrap({ data: { qrcode: 'abc' } })).toEqual({ qrcode: 'abc' });
    expect(unwrap({ qrcode: 'abc' })).toEqual({ qrcode: 'abc' });
    expect(unwrap([{ id: 1 }])).toEqual({});
  });

  it('lê o erro plano do gateway ("not authorized")', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: 'not authorized' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      ),
    );

    const error = await evolutionRequest(config, '/instance/status', { key: 'k' }).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(EvolutionApiError);
    expect((error as EvolutionApiError).kind).toBe('channel_auth_failed');
    expect((error as EvolutionApiError).message).toBe('not authorized');
  });

  it('reconhece "session already logged in" como pareamento concluído', () => {
    const error = new EvolutionApiError('bad_request', 400, 'session already logged in');
    expect(isAlreadyLoggedInError(error)).toBe(true);
    expect(isAlreadyLoggedInError(new EvolutionApiError('bad_request', 400, 'outro erro'))).toBe(
      false,
    );
  });

  it('manda a chave da instância no cabeçalho apikey', async () => {
    const fetchMock = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(
        new Response(JSON.stringify({ data: { connected: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await evolutionRequest(config, '/instance/status', { key: 'instance-token' });

    const init = fetchMock.mock.calls[0]?.[1];
    expect((init?.headers as Record<string, string>).apikey).toBe('instance-token');
  });
});

describe('configuração Evolution', () => {
  it('devolve null sem URL e chave global', () => {
    expect(readEvolutionConfig({ EVOLUTION_API_URL: 'https://evo.example.com' })).toBeNull();
    expect(readEvolutionConfig({})).toBeNull();
  });

  it('usa a URL pública da API quando não houver webhook específico', () => {
    const evolution = readEvolutionConfig({
      EVOLUTION_API_URL: 'https://evo.example.com/',
      EVOLUTION_GLOBAL_API_KEY: 'key',
      API_BASE_URL: 'https://api.example.com',
    });

    expect(evolution?.apiUrl).toBe('https://evo.example.com');
    expect(evolution?.webhookPublicUrl).toBe('https://api.example.com');
  });
});

describe('payload do webhook Evolution', () => {
  it('extrai o telefone do JID', () => {
    expect(phoneFromJid('5511999999999@s.whatsapp.net')).toBe('5511999999999');
    expect(phoneFromJid('5511999999999:12@s.whatsapp.net')).toBe('5511999999999');
    expect(phoneFromJid('120363@g.us')).toBeNull();
    expect(phoneFromJid(null)).toBeNull();
  });

  it('normaliza uma mensagem recebida', () => {
    const messages = normalizeEvolutionWebhook({
      event: 'Message',
      instance: 'crm-abc',
      data: {
        Info: {
          Chat: '5511999999999@s.whatsapp.net',
          Sender: '5511999999999@s.whatsapp.net',
          ID: 'WAMID-1',
          IsFromMe: false,
        },
        Message: { conversation: 'Olá, tudo bem?' },
      },
    });

    expect(messages).toEqual([
      { fromPhone: '5511999999999', body: 'Olá, tudo bem?', externalId: 'WAMID-1' },
    ]);
  });

  it('lê texto estendido e legenda de mídia', () => {
    const [extended] = normalizeEvolutionWebhook({
      event: 'Message',
      data: {
        Info: { Chat: '5511888888888@s.whatsapp.net', ID: '2' },
        Message: { extendedTextMessage: { text: 'Quero saber o preço' } },
      },
    });

    expect(extended?.body).toBe('Quero saber o preço');

    const [caption] = normalizeEvolutionWebhook({
      event: 'Message',
      data: {
        Info: { Chat: '5511888888888@s.whatsapp.net', ID: '3' },
        Message: { imageMessage: { caption: 'Foto do produto' } },
      },
    });

    expect(caption?.body).toBe('Foto do produto');
  });

  it('ignora eco do operador e eventos que não são mensagem', () => {
    expect(
      normalizeEvolutionWebhook({
        event: 'SendMessage',
        data: {
          Info: { Chat: '5511888888888@s.whatsapp.net', ID: '4', IsFromMe: true },
          Message: { conversation: 'Mensagem minha' },
        },
      }),
    ).toEqual([]);

    expect(
      normalizeEvolutionWebhook({
        event: 'QRCode',
        data: { qrcode: 'abc' },
      }),
    ).toEqual([]);
  });
});
