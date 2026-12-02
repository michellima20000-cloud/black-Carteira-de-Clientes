/**
 * Normalização do payload do webhook do gateway Evolution Go.
 *
 * O gateway entrega o proto do whatsmeow: `data.Info` traz o remetente e o
 * id da mensagem, `data.Message` traz o conteúdo. As grafias variam
 * (`Info`/`info`, `Chat`/`chat`, `conversation`/`text`), então a leitura é
 * feita de forma defensiva — o mesmo cuidado do `zap-crm-br`.
 */

export interface EvolutionInboundMessage {
  fromPhone: string;
  body: string;
  externalId: string | undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

/** Lê a primeira chave presente (aceita variação de caixa). */
export function pickRecord(
  source: Record<string, unknown> | null,
  ...keys: string[]
): Record<string, unknown> | null {
  if (!source) return null;

  for (const key of keys) {
    const value = asRecord(source[key]);
    if (value) return value;
  }

  return null;
}

/** Lê a primeira string não vazia entre as chaves informadas. */
export function pickString(
  source: Record<string, unknown> | null,
  ...keys: string[]
): string | null {
  if (!source) return null;

  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }

  return null;
}

export function pickBoolean(
  source: Record<string, unknown> | null,
  ...keys: string[]
): boolean {
  if (!source) return false;

  for (const key of keys) {
    if (source[key] === true) return true;
  }

  return false;
}

/** `5511999999999@s.whatsapp.net` → `5511999999999`. */
export function phoneFromJid(raw: string | null | undefined): string | null {
  if (!raw) return null;

  const match = raw.match(/^(\d+)(?::\d+)?@s\.whatsapp\.net$/);
  if (match) return match[1] ?? null;

  // Alguns gateways devolvem o número puro.
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 8 ? digits : null;
}

/** Texto puro da mensagem (texto, legenda de mídia). */
export function extractText(message: Record<string, unknown> | null): string {
  if (!message) return '';

  const conversation = pickString(message, 'conversation', 'Conversation');
  if (conversation) return conversation;

  const extended = pickRecord(message, 'extendedTextMessage', 'ExtendedTextMessage');
  const extendedText = pickString(extended, 'text', 'Text');
  if (extendedText) return extendedText;

  for (const key of [
    'imageMessage',
    'videoMessage',
    'audioMessage',
    'documentMessage',
    'stickerMessage',
  ]) {
    const media = pickRecord(message, key);
    const caption = pickString(media, 'caption', 'Caption');
    if (caption) return caption;
  }

  return '';
}

/**
 * Converte o corpo do webhook em uma lista de mensagens inbound.
 * Devolve lista vazia para eventos que não são mensagens (QR, conexão,
 * recibo de leitura) e para mensagens enviadas pelo próprio operador.
 */
export function normalizeEvolutionWebhook(payload: unknown): EvolutionInboundMessage[] {
  const root = asRecord(payload);
  if (!root) return [];

  const event = pickString(root, 'event', 'Event') ?? '';
  const normalizedEvent = event.replace(/[_\s-]/g, '').toUpperCase();

  // `MESSAGE` e `SEND_MESSAGE` são as famílias de mensagem. O evento que
  // chega traz o nome específico (`Message`, `SendMessage`, …).
  const isMessageEvent =
    normalizedEvent === 'MESSAGE' ||
    normalizedEvent === 'SENDMESSAGE' ||
    normalizedEvent === 'MESSAGESUPSERT';

  if (!isMessageEvent) return [];

  const data = root.data ?? root.Data;
  const records = Array.isArray(data) ? data : [data];

  const messages: EvolutionInboundMessage[] = [];

  for (const item of records) {
    const record = asRecord(item);
    if (!record) continue;

    const info = pickRecord(record, 'Info', 'info');
    const message = pickRecord(record, 'Message', 'message');

    const fromMe = pickBoolean(info, 'IsFromMe', 'fromMe') || normalizedEvent === 'SENDMESSAGE';
    if (fromMe) continue;

    const chatJid = pickString(info, 'Chat', 'chat');
    const senderJid = pickString(info, 'Sender', 'sender');
    const phone = phoneFromJid(chatJid ?? senderJid);
    if (!phone) continue;

    const body = extractText(message);
    if (!body) continue;

    messages.push({
      fromPhone: phone,
      body,
      externalId: pickString(info, 'ID', 'Id', 'id') ?? undefined,
    });
  }

  return messages;
}
