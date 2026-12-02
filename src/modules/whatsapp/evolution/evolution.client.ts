/**
 * Cliente HTTP do gateway Evolution Go.
 *
 * Adaptado do cliente do projeto `zap-crm-br` (`src/lib/evolution/client.ts`),
 * que mediu o comportamento real do servidor:
 *
 * - Erros vêm como `{"error":"not authorized"}` (string plana) em JSON, ou
 *   `text/plain` cru em 404 — nunca o envelope `{success,error:{code,message}}`.
 * - Sucesso coexiste em três formatos (`{data,...}`, objeto cru, array cru).
 * - O escopo da chave é POR ENDPOINT: gerenciamento de instância usa a chave
 *   global, enquanto QR/pair/send usam o token da instância.
 */

import type { EvolutionConfig } from './evolution.config';

export type EvolutionErrorKind =
  | 'channel_auth_failed'
  | 'bad_request'
  | 'not_found'
  | 'channel_unavailable';

export class EvolutionApiError extends Error {
  readonly kind: EvolutionErrorKind;
  readonly status: number;

  constructor(kind: EvolutionErrorKind, status: number, message: string) {
    super(message);
    this.name = 'EvolutionApiError';
    this.kind = kind;
    this.status = status;
  }
}

function errorKindForStatus(status: number): EvolutionErrorKind {
  if (status === 401 || status === 403) return 'channel_auth_failed';
  if (status === 400) return 'bad_request';
  if (status === 404) return 'not_found';
  return 'channel_unavailable';
}

/** `data.qrcode ?? data.Qrcode ?? data.qrCode` — a grafia real é minúscula. */
export function unwrap(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body) && 'data' in body) {
    const data = body.data;
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }
  }

  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }

  return {};
}

/**
 * A instância já está pareada — `GET /instance/qr` devolve
 * `400 {"error":"session already logged in"}`. Não é falha: a UI deve
 * mostrar o WhatsApp como conectado.
 */
export function isAlreadyLoggedInError(error: unknown): boolean {
  return (
    error instanceof EvolutionApiError &&
    error.status === 400 &&
    /already logged in/i.test(error.message)
  );
}

interface EvolutionRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Chave a usar: global (gerência) ou o token da instância. */
  key: string;
  body?: unknown;
  timeoutMs?: number;
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Requisição central com timeout via AbortController. */
export async function evolutionRequest(
  config: EvolutionConfig,
  path: string,
  { method = 'GET', key, body, timeoutMs }: EvolutionRequestOptions,
): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    timeoutMs ?? config.requestTimeoutMs,
  );

  let response: Response;
  try {
    response = await fetch(`${config.apiUrl}${path}`, {
      method,
      headers: {
        apikey: key,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timeout);
    const message = error instanceof Error ? error.message : String(error);
    throw new EvolutionApiError(
      'channel_unavailable',
      0,
      `Evolution request failed: ${message}`,
    );
  } finally {
    clearTimeout(timeout);
  }

  const contentType = response.headers.get('content-type') ?? '';
  const raw = await response.text();
  const parsed =
    contentType.includes('application/json') && raw ? safeJsonParse(raw) : null;

  if (!response.ok) {
    const message =
      typeof (parsed as { error?: unknown } | null)?.error === 'string'
        ? (parsed as { error: string }).error
        : ((parsed as { error?: { message?: string } } | null)?.error?.message ??
          (parsed as { message?: string } | null)?.message ??
          (raw.trim() || `HTTP ${response.status}`));

    throw new EvolutionApiError(errorKindForStatus(response.status), response.status, message);
  }

  return parsed ?? raw;
}
