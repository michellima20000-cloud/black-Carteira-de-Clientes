import type { AuthenticationCreds, WASocket } from '@whiskeysockets/baileys';
import type { Agent } from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { DatabaseClient } from '../../shared/db/prisma';
import { AppError } from '../../shared/http/app-error';
import { TenantStore } from '../../shared/db/tenant-store';
import { WhatsappSessionStore, type WhatsappSessionRow } from './qr-session.store';
import { isPairedBaileysCreds, isUsableBaileysCreds } from './qr-session.store';
import type {
  QrSessionState,
  SessionEvent,
  WhatsappProvider,
} from './whatsapp-provider.types';

export type { QrSessionState, QrSessionStatus } from './whatsapp-provider.types';

/**
 * O Baileys é carregado sob demanda (import dinâmico) para que uma falha
 * pontual na biblioteca nunca impeça a API de subir — o QR Code apenas
 * responde com uma mensagem de erro amigável nesse caso.
 */
type BaileysModule = Awaited<ReturnType<typeof importBaileys>>;

async function importBaileys(): Promise<
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  typeof import('@whiskeysockets/baileys')
> {
  return import('@whiskeysockets/baileys');
}

let baileysModule: BaileysModule | null = null;

async function loadBaileys(): Promise<BaileysModule> {
  if (!baileysModule) {
    baileysModule = await importBaileys();
  }
  return baileysModule;
}

/** Estado inicial de uma conta sem sessão ativa. */
export function emptyQrSessionState(
  storage: 'ok' | 'unavailable' = 'ok',
  storageError: string | null = null,
): QrSessionState {
  return {
    status: 'IDLE',
    qr: null,
    pairingCode: null,
    phoneNumber: null,
    error: null,
    storage,
    storageError,
    registered: false,
    socketOpen: false,
    lastDisconnect: null,
    qrGeneratedAt: null,
    updatedAt: new Date().toISOString(),
  };
}

interface SessionRuntime {
  socket: WASocket;
  state: QrSessionState;
  creds: AuthenticationCreds;
  /**
   * O pareamento já foi confirmado pelo WhatsApp nesta sessão.
   *
   * Fica no runtime (e não só nas credenciais) porque o Baileys sinaliza o
   * pareamento concluído por um `creds.update` — e é justamente esse evento
   * que costuma chegar junto com o 515 que reinicia o socket.
   */
  pairingCompleted: boolean;
}

function jidToPhone(jid: string | null | undefined): string {
  if (!jid) return '';
  const user = jid.split('@')[0] ?? '';
  return user.replace(/\D/g, '');
}

function phoneToJid(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return `${digits}@s.whatsapp.net`;
}

function extractText(message: unknown): string {
  const content = message as
    | {
        conversation?: string;
        extendedTextMessage?: { text?: string };
        imageMessage?: { caption?: string };
        videoMessage?: { caption?: string };
      }
    | undefined;

  return (
    content?.conversation ??
    content?.extendedTextMessage?.text ??
    content?.imageMessage?.caption ??
    content?.videoMessage?.caption ??
    ''
  );
}

function describeError(error: unknown): string {
  if (error instanceof AppError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'Não foi possível iniciar a sessão do WhatsApp.';
}

export interface WhatsappSessionManagerOptions {
  database: DatabaseClient;
  encryptionKey: string;
  /**
   * Proxy HTTP/HTTPS para a conexão com o WhatsApp Web.
   *
   * Sem isso, logins vindos de IP de datacenter (Render) são recusados pelo
   * WhatsApp: o pareamento é aceito no celular e a conexão cai na hora.
   */
  proxyUrl?: string | undefined;
  logger?: {
    info: (payload: unknown, message?: string) => void;
    warn: (payload: unknown, message?: string) => void;
    error: (payload: unknown, message?: string) => void;
  };
}

/** Logger silencioso compatível com a interface esperada pelo Baileys (pino-like). */
interface SocketLogger {
  level: string;
  child: (obj: Record<string, unknown>) => SocketLogger;
  trace: (obj: unknown, msg?: string) => void;
  debug: (obj: unknown, msg?: string) => void;
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
}

function createSilentLogger(): SocketLogger {
  const noop = () => undefined;
  return {
    level: 'silent',
    child: () => createSilentLogger(),
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
  };
}

/**
 * Gerencia uma sessão do WhatsApp Web por conta usando Baileys.
 *
 * O usuário conecta lendo um QR Code no próprio celular (Aparelhos conectados),
 * sem precisar de conta Meta Business, token ou webhook.
 */
export class WhatsappSessionManager implements WhatsappProvider {
  readonly name = 'baileys' as const;

  private readonly sessions = new Map<string, SessionRuntime>();
  private readonly states = new Map<string, QrSessionState>();
  /** Últimos eventos da sessão por conta — diagnóstico passo a passo. */
  private readonly events = new Map<string, SessionEvent[]>();
  private readonly reconnectTimers = new Map<string, NodeJS.Timeout>();
  private readonly disconnecting = new Set<string>();
  /**
   * Socket encerrado de propósito (para gerar um QR Code novo).
   *
   * Sem esta marca, o encerramento intentional era lido como uma queda e
   * disparava reconexão automática — que gerava outro QR Code, que derrubava
   * o socket outra vez, num laço de 5 em 5 segundos (o QR nunca ficava
   * estável o bastante para ser escaneado).
   */
  private readonly restarting = new Set<string>();
  /** Gravações de credenciais em andamento (evita corrida com a limpeza). */
  private readonly pendingSaves = new Map<string, Promise<void>>();
  private storageAvailable = true;
  private storageError: string | null = null;
  private readonly store: WhatsappSessionStore;
  private readonly database: DatabaseClient;
  private readonly encryptionKey: string;
  private readonly proxyAgent: Agent | undefined;
  private readonly logger: WhatsappSessionManagerOptions['logger'];

  constructor(options: WhatsappSessionManagerOptions) {
    this.database = options.database;
    this.encryptionKey = options.encryptionKey;
    this.logger = options.logger;
    this.store = new WhatsappSessionStore(options.database, options.encryptionKey);
    // O `ws` aceita qualquer agente HTTP; o tipo do Baileys exige `https.Agent`,
    // mas o `HttpsProxyAgent` cobre o contrato na prática.
    this.proxyAgent = options.proxyUrl
      ? (new HttpsProxyAgent(options.proxyUrl) as unknown as Agent)
      : undefined;
  }

  /** O Baileys roda dentro do próprio backend: está sempre disponível. */
  isAvailable(): boolean {
    return true;
  }

  getState(accountId: string): QrSessionState {
    const state =
      this.sessions.get(accountId)?.state ??
      this.states.get(accountId) ??
      emptyQrSessionState(
        this.storageAvailable ? 'ok' : 'unavailable',
        this.storageError,
      );

    return { ...state, events: this.events.get(accountId) ?? [] };
  }

  isConnected(accountId: string): boolean {
    return this.getState(accountId).status === 'CONNECTED';
  }

  /**
   * Inicia a sessão e devolve o estado atual (com QR, quando disponível).
   *
   * Por padrão NÃO reinicia uma sessão já ativa: reiniciar invalidaria o QR
   * Code que o usuário está escaneando naquele momento. Use `force: true`
   * apenas para gerar um QR novo.
   */
  async start(
    accountId: string,
    options: { force?: boolean; creds?: AuthenticationCreds } = {},
  ): Promise<QrSessionState> {
    try {
      return await this.openSession(accountId, options);
    } catch (error) {
      const message = describeError(error);
      this.logger?.error({ err: error, accountId }, 'Falha ao iniciar a sessão do WhatsApp');
      this.setState(accountId, {
        ...this.getState(accountId),
        status: 'ERROR',
        qr: null,
        pairingCode: null,
        error: message,
        socketOpen: false,
        updatedAt: new Date().toISOString(),
      });
      throw new AppError(500, 'WHATSAPP_QR_START_FAILED', message);
    }
  }

  private async openSession(
    accountId: string,
    options: { force?: boolean; creds?: AuthenticationCreds },
  ): Promise<QrSessionState> {
    const existing = this.sessions.get(accountId);

    if (existing && !options.force) {
      const active = ['CONNECTING', 'AWAITING_SCAN', 'CONNECTED'].includes(existing.state.status);
      if (active) {
        return this.getState(accountId);
      }
    }

    if (existing) {
      this.clearReconnectTimer(accountId);
      // O socket anterior é encerrado de propósito: a queda não deve
      // disparar reconexão automática (o novo socket assume daqui em diante).
      this.restarting.add(accountId);
      try {
        existing.socket.end(undefined);
      } catch {
        // Ignora erros ao encerrar a sessão anterior
      } finally {
        this.restarting.delete(accountId);
      }
      this.sessions.delete(accountId);
    }

    let stored: WhatsappSessionRow | null = null;
    try {
      stored = await this.store.load(accountId);
      this.storageAvailable = true;
      this.storageError = null;
    } catch (error) {
      // Sem persistência a sessão ainda funciona, mas precisa ser escaneada novamente.
      this.storageAvailable = false;
      this.storageError = error instanceof Error ? error.message : String(error);
      this.logger?.warn({ err: error, accountId }, 'Sessão anterior não pôde ser carregada');
    }

    const baileys = await loadBaileys();

    // Credenciais guardadas incompletas (`{}` ou sem `noiseKey`) não podem
    // abrir um socket: o Baileys morre no handshake com
    // "Cannot read properties of undefined (reading 'public')". Nesse caso a
    // sessão é recomeçada do zero (novo QR Code) e o registro quebrado é
    // apagado para não voltar a quebrar no próximo deploy.
    const storedCreds = stored?.creds ?? null;

    // A sessão pode ser reaberta com as credenciais já atualizadas em memória
    // (reconexão após o 515 do pareamento) — elas são mais novas do que a
    // cópia guardada no banco.
    const reusableCreds =
      (options.creds && isUsableBaileysCreds(options.creds) ? options.creds : null) ??
      (storedCreds && isUsableBaileysCreds(storedCreds) ? storedCreds : null);

    if (stored && !storedCreds && !reusableCreds) {
      this.logger?.warn(
        { accountId },
        'Sessão salva sem credenciais completas — recomeçando com um QR Code novo',
      );
      await this.store.clear(accountId).catch(() => undefined);
    }

    const creds: AuthenticationCreds = reusableCreds ?? baileys.initAuthCreds();
    // O pareamento só é considerado concluído quando o WhatsApp confirma —
    // é isso que permite reiniciar o socket depois do 515 pós-pareamento.
    const pairingCompleted = isPairedBaileysCreds(creds);
    const keys = this.store.createKeyStore(accountId, stored?.keys ?? {}, {
      convertAppStateSyncKey: (value) =>
        baileys.proto.Message.AppStateSyncKeyData.fromObject(
          value as Parameters<typeof baileys.proto.Message.AppStateSyncKeyData.fromObject>[0],
        ),
    });

    // Se a consulta da versão mais recente falhar, usa uma versão estável conhecida.
    const latest = await baileys.fetchLatestBaileysVersion().catch(() => null);
    const version = latest?.version ?? ([2, 3000, 1029133823] as [number, number, number]);

    const socket = baileys.makeWASocket({
      version,
      auth: { creds, keys },
      logger: createSilentLogger(),
      browser: baileys.Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      printQRInTerminal: false,
      connectTimeoutMs: 60_000,
      retryRequestDelayMs: 500,
      getMessage: () => Promise.resolve(undefined),
      // Sem proxy o WhatsApp recusa o login quando o servidor está em IP de
      // datacenter (a conexão cai assim que o celular confirma o pareamento).
      ...(this.proxyAgent ? { agent: this.proxyAgent } : {}),
    });

    const state: QrSessionState = {
      status: 'CONNECTING',
      qr: null,
      pairingCode: null,
      // O número vem do banco ou das credenciais do pareamento — assim ele
      // não some na reconexão logo após o pareamento.
      phoneNumber: stored?.phoneNumber ?? (jidToPhone(creds.me?.id) || null),
      error: null,
      storage: this.storageAvailable ? 'ok' : 'unavailable',
      storageError: this.storageError,
      registered: pairingCompleted,
      socketOpen: false,
      lastDisconnect: null,
      qrGeneratedAt: null,
      updatedAt: new Date().toISOString(),
    };

    this.sessions.set(accountId, { socket, state, creds, pairingCompleted });
    this.setState(accountId, state);
    this.logEvent(
      accountId,
      'sessão iniciada',
      pairingCompleted
        ? 'pareamento anterior restaurado'
        : storedCreds
          ? 'credenciais carregadas'
          : 'novo pareamento',
    );

    socket.ev.on('creds.update', () => {
      const currentCreds = socket.authState.creds;
      const runtime = this.sessions.get(accountId);

      if (runtime) {
        runtime.creds = currentCreds;
      }

      // O Baileys não marca `registered = true` no fluxo do QR Code: quem
      // confirma o pareamento é o `account`/`signalIdentities` gravados pelo
      // `configureSuccessfulPairing`. Sem isso, o pareamento bem-sucedido era
      // lido como "ainda não pareado" e o 515 seguinte apagava a sessão.
      const paired =
        currentCreds.registered === true || isPairedBaileysCreds(currentCreds);

      if (runtime && paired) {
        runtime.pairingCompleted = true;
      }

      const phoneNumber = jidToPhone(currentCreds.me?.id);
      const registered = paired;

      this.setState(accountId, {
        ...this.getState(accountId),
        phoneNumber: phoneNumber || this.getState(accountId).phoneNumber,
        registered,
      });

      if (registered) {
        this.logger?.info({ accountId, phoneNumber }, 'Pareamento confirmado pelo WhatsApp');
      }

      this.logEvent(
        accountId,
        'credenciais atualizadas',
        registered ? `pareamento confirmado${phoneNumber ? ` (${phoneNumber})` : ''}` : 'ainda não pareado',
      );

      const save = this.store.saveCredentials(accountId, currentCreds).catch((error: unknown) => {
        this.logger?.error({ err: error, accountId }, 'Falha ao salvar credenciais da sessão');
      });
      this.pendingSaves.set(accountId, save);
    });

    socket.ev.on('connection.update', (update) => {
      const pairingCode = (update as { pairingCode?: string }).pairingCode;

      if (update.qr) {
        this.setState(accountId, {
          ...this.getState(accountId),
          status: 'AWAITING_SCAN',
          qr: update.qr,
          qrGeneratedAt: new Date().toISOString(),
          error: null,
        });
        this.logEvent(accountId, 'QR Code gerado', 'aguardando leitura no celular');
      }

      if (pairingCode) {
        this.setState(accountId, {
          ...this.getState(accountId),
          status: 'AWAITING_SCAN',
          pairingCode,
        });
      }

      if (update.connection === 'open') {
        const phoneNumber = jidToPhone(socket.user?.id ?? socket.authState.creds.me?.id);
        this.setState(accountId, {
          ...this.getState(accountId),
          status: 'CONNECTED',
          qr: null,
          pairingCode: null,
          phoneNumber,
          registered: true,
          socketOpen: true,
          error: null,
        });
        this.logEvent(accountId, 'conexão estabelecida', phoneNumber ?? undefined);
        void this.store
          .updateStatus(accountId, 'CONNECTED', phoneNumber)
          .catch((error: unknown) => {
            this.logger?.error({ err: error, accountId }, 'Falha ao salvar status da sessão');
          });
      }

      if (update.connection === 'close') {
        // Desconexão solicitada pelo usuário: não é erro.
        if (this.disconnecting.has(accountId)) {
          this.dropSession(accountId);
          return;
        }

        // Socket encerrado de propósito para gerar um QR Code novo: não é
        // queda e não deve disparar reconexão automática.
        if (this.restarting.has(accountId)) {
          return;
        }

        const disconnect = update.lastDisconnect as
          | { error?: { output?: { statusCode?: number }; message?: string } }
          | undefined;
        const statusCode = disconnect?.error?.output?.statusCode;
        const reason = disconnect?.error?.message;
        const loggedOut = statusCode === baileys.DisconnectReason.loggedOut;
        const restartRequired = statusCode === baileys.DisconnectReason.restartRequired;

        const runtime = this.sessions.get(accountId);
        const pairingCompleted =
          runtime?.pairingCompleted === true || isPairedBaileysCreds(socket.authState.creds);

        // O 515 ("Stream Errored - restart required") que chega logo depois do
        // `pair-success` é o passo normal do Baileys: o pareamento foi
        // aceito e o socket precisa ser reaberto com as credenciais já
        // atualizadas. Tratar isso como falha apagava a sessão e devolvia o
        // usuário para a tela de QR Code num laço infinito.
        const expectedRestart = restartRequired && pairingCompleted;

        const errorMessage = loggedOut
          ? 'Sessão encerrada no celular. Escaneie o QR Code novamente.'
          : expectedRestart
            ? 'Pareamento concluído — o WhatsApp pediu para reiniciar a conexão. Reconectando automaticamente...'
            : restartRequired
              ? 'O WhatsApp pediu para reiniciar a conexão. Reconectando automaticamente...'
              : `Conexão com o WhatsApp caiu${
                  statusCode ? ` (código ${statusCode})` : ''
                }${reason ? `: ${reason}` : '. Reconectando automaticamente...'}`;

        this.setState(accountId, {
          ...this.getState(accountId),
          status: expectedRestart ? 'CONNECTING' : 'DISCONNECTED',
          qr: null,
          socketOpen: false,
          lastDisconnect: {
            code: statusCode ?? null,
            reason: reason ?? null,
            at: new Date().toISOString(),
          },
          error: expectedRestart ? null : errorMessage,
        });

        this.logger?.error(
          {
            accountId,
            statusCode: statusCode ?? null,
            reason: reason ?? null,
            pairingCompleted,
          },
          'Sessão do WhatsApp encerrada',
        );

        this.logEvent(
          accountId,
          expectedRestart ? 'pareamento concluído, reiniciando' : 'conexão caiu',
          expectedRestart
            ? 'código 515 — reinício esperado logo após o pareamento'
            : `código ${statusCode ?? 'desconhecido'}${reason ? ` — ${reason}` : ''}`,
        );

        if (!expectedRestart) {
          void this.store
            .updateStatus(accountId, 'DISCONNECTED')
            .catch(() => undefined);
        }

        if (loggedOut) {
          // Sessão encerrada no celular (ou login recusado pelo WhatsApp):
          // limpa as credenciais para o próximo QR Code começar de um
          // pareamento totalmente novo.
          void this.clearStoredSession(accountId);
          this.setState(accountId, {
            ...this.getState(accountId),
            status: 'ERROR',
            qr: null,
            error:
              'O WhatsApp encerrou a sessão logo após o pareamento (código 401). Isso acontece quando o servidor está em um IP bloqueado pelo WhatsApp — use um proxy residencial (WHATSAPP_PROXY_URL) ou rode o gateway Evolution em uma VPS.',
          });
          this.dropSession(accountId);
        } else if (restartRequired && !pairingCompleted) {
          // O pareamento não foi concluído (ex.: o celular recusou ou o
          // handshake falhou): o reinício não adianta — é preciso escanear
          // um QR Code novo.
          this.setState(accountId, {
            ...this.getState(accountId),
            status: 'ERROR',
            qr: null,
            error:
              'O pareamento com o WhatsApp não foi concluído. Gere um novo QR Code e leia novamente no celular.',
          });
          void this.clearStoredSession(accountId);
          this.dropSession(accountId);
        } else if (!isUsableBaileysCreds(socket.authState.creds)) {
          // A sessão morreu por credencial incompleta (o handshake do Baileys
          // quebra com "reading 'public'"). Reconectar com a mesma credencial
          // quebrada só repetiria a queda em loop — recomeça do zero e pede
          // um QR Code novo.
          this.setState(accountId, {
            ...this.getState(accountId),
            status: 'ERROR',
            qr: null,
            error:
              'A sessão salva no servidor estava incompleta e foi reiniciada. Gere um novo QR Code para reconectar.',
          });
          void this.clearStoredSession(accountId);
          this.dropSession(accountId);
        } else {
          // 515 (restart required) e demais quedas: recria o socket mantendo
          // as credenciais — o pareamento é preservado e volta sozinho.
          this.scheduleReconnect(accountId, restartRequired ? 1_500 : 5_000);
        }
      }
    });

    socket.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const message of messages) {
        if (message.key.fromMe) continue;

        const body = extractText(message.message);
        if (!body) continue;

        const remoteJid = message.key.remoteJid ?? '';
        if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid.endsWith('@broadcast')) {
          continue;
        }

        const fromPhone = jidToPhone(remoteJid);
        if (!fromPhone) continue;

        void new TenantStore(this.database, accountId)
          .receiveInboundMessage({
            fromPhone,
            body,
            externalId: message.key.id ?? undefined,
            provider: 'WHATSAPP_WEB',
          })
          .catch((error: unknown) => {
            this.logger?.error({ err: error, accountId }, 'Falha ao registrar mensagem recebida');
          });
      }
    });

    return this.getState(accountId);
  }

  /** Reconecta automaticamente após uma queda inesperada de conexão. */
  private scheduleReconnect(accountId: string, delayMs = 5_000): void {
    this.clearReconnectTimer(accountId);

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(accountId);
      const runtime = this.sessions.get(accountId);

      // Usa as credenciais mais recentes do socket: o Baileys atualiza o
      // objeto `authState.creds` in-place durante o pareamento, e é nele que
      // ficam o `me`/`account` que transformam a reconexão em um LOGIN (sem
      // pedir QR Code de novo). Recarregar só do banco perderia esse estado.
      const latestCreds = runtime?.socket.authState?.creds ?? runtime?.creds;
      const reconnect = latestCreds ? { force: true, creds: latestCreds } : { force: true };

      this.logEvent(accountId, 'reconectando', 'mantendo o pareamento');
      void this.start(accountId, reconnect).catch((error: unknown) => {
        this.logger?.warn({ err: error, accountId }, 'Falha ao reconectar o WhatsApp');
      });
    }, delayMs);

    timer.unref?.();
    this.reconnectTimers.set(accountId, timer);
  }

  /**
   * Apaga a sessão guardada no banco.
   *
   * Aguarda a gravação de credenciais que estiver em andamento: sem isso a
   * limpeza podia ser sobrescrita pela gravação e a sessão voltava quebrada
   * (o Baileys morria no handshake com "reading 'public'").
   */
  private async clearStoredSession(accountId: string): Promise<void> {
    const pending = this.pendingSaves.get(accountId);
    if (pending) {
      await pending.catch(() => undefined);
      this.pendingSaves.delete(accountId);
    }
    await this.store.clear(accountId).catch(() => undefined);
  }

  private clearReconnectTimer(accountId: string): void {
    const timer = this.reconnectTimers.get(accountId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(accountId);
    }
  }

  /** Envia uma mensagem pelo WhatsApp Web. Retorna false quando não há sessão ativa. */
  async sendMessage(accountId: string, toPhone: string, body: string): Promise<boolean> {
    const runtime = this.sessions.get(accountId);
    if (!runtime || runtime.state.status !== 'CONNECTED') return false;

    try {
      await runtime.socket.sendMessage(phoneToJid(toPhone), {
        text: body,
      });
      return true;
    } catch (error) {
      this.logger?.error({ err: error, accountId }, 'Falha ao enviar mensagem pelo WhatsApp Web');
      return false;
    }
  }

  /** Contas com sessão ativa no processo (diagnóstico). */
  listAccountIds(): string[] {
    return [...new Set([...this.sessions.keys(), ...this.states.keys()])];
  }

  /** O Baileys mantém o estado em memória: não há consulta externa a fazer.
   * O método existe para que o polling do frontend funcione igual nos dois
   * provedores.
   */
  refresh(accountId: string): Promise<QrSessionState> {
    const state = this.getState(accountId);
    const runtime = this.sessions.get(accountId);

    // `socketOpen` reflete o WebSocket real (não o evento 'open', que só
    // acontece depois do pareamento): é o que diz se ainda dá para escanear
    // o QR Code que está na tela.
    const socketOpen = runtime?.socket.ws?.isOpen === true;

    if (socketOpen !== state.socketOpen) {
      this.setState(accountId, { ...state, socketOpen });
    }

    return Promise.resolve(this.getState(accountId));
  }

  /**
   * Gera o código de pareamento de 8 dígitos — alternativa ao QR Code para
   * quem não consegue usar a câmera (mesma opção do `zap-crm-br`, onde o
   * gateway Evolution oferece `/instance/pair`).
   *
   * O número precisa estar no formato internacional, só dígitos
   * (ex.: `5511999999999`).
   */
  async pair(accountId: string, phone: string): Promise<QrSessionState> {
    const digits = phone.replace(/\D/g, '');

    if (digits.length < 8 || digits.length > 15) {
      throw new AppError(
        400,
        'WHATSAPP_PAIR_INVALID_PHONE',
        'Informe o número do celular com DDD e código do país (só números).',
      );
    }

    const state = await this.start(accountId);

    if (state.status === 'CONNECTED') {
      throw new AppError(
        409,
        'WHATSAPP_ALREADY_CONNECTED',
        'Este WhatsApp já está conectado. Desconecte antes de parear outro número.',
      );
    }

    const runtime = this.sessions.get(accountId);
    if (!runtime) {
      throw new AppError(
        500,
        'WHATSAPP_PAIR_FAILED',
        'Não foi possível iniciar a sessão para gerar o código de pareamento.',
      );
    }

    try {
      await this.waitForSocketReady(runtime);
      const code = await runtime.socket.requestPairingCode(digits);

      this.setState(accountId, {
        ...this.getState(accountId),
        status: 'AWAITING_SCAN',
        pairingCode: code,
        error: null,
      });
    } catch (error) {
      const message = describeError(error);
      this.logger?.error({ err: error, accountId }, 'Falha ao gerar o código de pareamento');
      this.setState(accountId, {
        ...this.getState(accountId),
        status: 'ERROR',
        pairingCode: null,
        error: message,
      });
      throw new AppError(500, 'WHATSAPP_PAIR_FAILED', message);
    }

    return this.getState(accountId);
  }

  /**
   * O código de pareamento só pode ser pedido com o WebSocket já aberto —
   * logo depois de `start()` a conexão ainda pode estar subindo, e pedir o
   * código nesse instante falha com "Connection Closed".
   */
  private async waitForSocketReady(
    runtime: SessionRuntime,
    timeoutMs = 20_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (runtime.socket.ws?.isOpen) return;
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
    }

    throw new AppError(
      504,
      'WHATSAPP_PAIR_TIMEOUT',
      'A conexão com o WhatsApp ainda não ficou pronta. Tente novamente em alguns segundos.',
    );
  }

  async disconnect(accountId: string): Promise<void> {
    this.clearReconnectTimer(accountId);
    this.disconnecting.add(accountId);

    const runtime = this.sessions.get(accountId);
    if (runtime) {
      try {
        await runtime.socket.logout();
      } catch {
        // Ignora erros no logout
      }
      try {
        runtime.socket.end(undefined);
      } catch {
        // Ignora erros no encerramento
      }
      this.sessions.delete(accountId);
    }

    await this.clearStoredSession(accountId);
    this.events.delete(accountId);
    this.setState(accountId, emptyQrSessionState(
      this.storageAvailable ? 'ok' : 'unavailable',
      this.storageError,
    ));

    this.disconnecting.delete(accountId);
  }

  /** Restaura sessões já conectadas quando a API sobe. */
  async restoreSessions(): Promise<void> {
    try {
      const rows = await this.database.whatsappSession.findMany({
        where: { status: 'CONNECTED' },
        select: { accountId: true },
      });

      this.storageAvailable = true;
      this.storageError = null;

      for (const row of rows) {
        this.logger?.info({ accountId: row.accountId }, 'Restaurando sessão do WhatsApp');
        await this.start(row.accountId);
      }
    } catch (error) {
      this.storageAvailable = false;
      this.storageError = error instanceof Error ? error.message : String(error);
      this.logger?.warn({ err: error }, 'Não foi possível restaurar as sessões do WhatsApp');
    }
  }

  /**
   * Registra um evento da sessão (últimos 15 por conta).
   *
   * É o que permite responder "onde exatamente a conexão parou?" sem depender
   * do log do servidor: o frontend mostra esses eventos no diagnóstico.
   */
  private logEvent(accountId: string, event: string, detail: string | null = null): void {
    const list = this.events.get(accountId) ?? [];
    list.push({ at: new Date().toISOString(), event, detail });
    this.events.set(accountId, list.slice(-15));
  }

  /**
   * Encerra o socket mas mantém o estado (com o motivo da queda) em memória.
   *
   * Sem isso, a sessão sumia do painel junto com a explicação — e o usuário
   * via só um "Desconectado" sem saber o motivo.
   */
  private dropSession(accountId: string): void {
    const runtime = this.sessions.get(accountId);
    if (runtime) {
      this.states.set(accountId, runtime.state);
    }
    this.sessions.delete(accountId);
  }

  private setState(accountId: string, state: QrSessionState): void {
    const next = { ...state, updatedAt: new Date().toISOString() };
    const runtime = this.sessions.get(accountId);

    if (runtime) {
      runtime.state = next;
    } else {
      this.states.set(accountId, next);
    }
  }

  /** Converte o estado do Baileys em JSON serializável (usado em logs). */
  static describeState(state: QrSessionState): string {
    return JSON.stringify({ ...state, qr: state.qr ? 'presente' : null });
  }
}
