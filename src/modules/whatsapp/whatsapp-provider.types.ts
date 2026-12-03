/**
 * Contrato dos provedores de WhatsApp Web (QR Code).
 *
 * Existem duas implementações:
 *
 * - `baileys`: o socket do Baileys roda dentro do nosso backend (padrão).
 * - `evolution`: um gateway Evolution Go auto-hospedado cuida do pareamento
 *   (mesma abordagem usada pelo projeto `zap-crm-br`), e o backend só fala
 *   HTTP com ele.
 *
 * A API HTTP (`/whatsapp/qr*`) e o frontend são iguais nos dois casos: o
 * usuário lê o QR Code (ou usa o código de pareamento) e as mensagens chegam
 * em Conversas.
 */

export type QrSessionStatus =
  | 'IDLE'
  | 'CONNECTING'
  | 'AWAITING_SCAN'
  | 'CONNECTED'
  | 'DISCONNECTED'
  | 'ERROR';

export interface QrSessionState {
  status: QrSessionStatus;
  qr: string | null;
  pairingCode: string | null;
  phoneNumber: string | null;
  error: string | null;
  /** Indica se a sessão está sendo persistida no banco (ok = persistente). */
  storage: 'ok' | 'unavailable';
  /** Detalhe do erro de persistência (quando storage = unavailable). */
  storageError: string | null;
  /** O WhatsApp já confirmou o pareamento deste socket. */
  registered: boolean;
  /** O WebSocket com o WhatsApp está aberto. */
  socketOpen: boolean;
  /** Última queda registrada (código e motivo) — diagnóstico de falhas. */
  lastDisconnect: { code: number | null; reason: string | null; at: string } | null;
  /** Quando o QR Code atual foi gerado (para saber há quanto tempo espera). */
  qrGeneratedAt: string | null;
  /** Últimos eventos da sessão (diagnóstico passo a passo). */
  events?: SessionEvent[];
  updatedAt: string;
}

export interface SessionEvent {
  at: string;
  event: string;
  detail: string | null;
}

export type WhatsappProviderName = 'baileys' | 'evolution';

export interface WhatsappProvider {
  /** Identificador do provedor ativo (exposto para o frontend). */
  readonly name: WhatsappProviderName;
  /** `false` quando o provedor está configurado mas sem as credenciais necessárias. */
  isAvailable(): boolean;
  getState(accountId: string): QrSessionState;
  /** Inicia (ou retoma) a sessão. `force` invalida o QR Code anterior. */
  start(accountId: string, options?: { force?: boolean }): Promise<QrSessionState>;
  /** Gera o código de pareamento de 8 dígitos (alternativa ao QR Code). */
  pair(accountId: string, phone: string): Promise<QrSessionState>;
  /** Atualiza o estado a partir do provedor (usado no polling do frontend). */
  refresh(accountId: string): Promise<QrSessionState>;
  /** Encerra a sessão e apaga as credenciais guardadas. */
  disconnect(accountId: string): Promise<void>;
  /** Envia uma mensagem. `false` quando não há sessão ativa. */
  sendMessage(accountId: string, toPhone: string, body: string): Promise<boolean>;
  /** Contas com sessão ativa no processo (diagnóstico). */
  listAccountIds(): string[];
}
