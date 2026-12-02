/**
 * Configuração do gateway Evolution Go (provedor alternativo de WhatsApp).
 *
 * Mesma premissa do projeto `zap-crm-br`: o pareamento por QR Code acontece
 * dentro de um gateway Evolution auto-hospedado, e o nosso backend só fala
 * HTTP com ele. Nenhuma variável é obrigatória — sem `EVOLUTION_API_URL` e
 * `EVOLUTION_GLOBAL_API_KEY` o provedor fica desabilitado e o backend
 * continua usando o Baileys.
 */

export interface EvolutionConfig {
  /** URL base do gateway, sem barra no final. */
  apiUrl: string;
  /** Chave global (escopo das operações de gerenciamento de instância). */
  globalApiKey: string;
  /** Prefixo do nome das instâncias criadas no gateway. */
  instancePrefix: string;
  /** URL pública da API — usada para montar a URL do webhook. */
  webhookPublicUrl: string | null;
  requestTimeoutMs: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) return fallback;
  return value;
}

/**
 * Lê a configuração do gateway. Devolve `null` quando falta qualquer uma das
 * duas variáveis sem as quais nenhuma chamada à Evolution é possível.
 */
export function readEvolutionConfig(
  env: Record<string, string | undefined> = process.env,
): EvolutionConfig | null {
  const apiUrl = env.EVOLUTION_API_URL?.trim();
  const globalApiKey = env.EVOLUTION_GLOBAL_API_KEY?.trim();
  if (!apiUrl || !globalApiKey) return null;

  return {
    apiUrl: apiUrl.replace(/\/+$/, ''),
    globalApiKey,
    instancePrefix: env.EVOLUTION_INSTANCE_PREFIX?.trim() || 'crm',
    webhookPublicUrl:
      env.EVOLUTION_WEBHOOK_PUBLIC_URL?.trim() ||
      env.API_BASE_URL?.trim() ||
      null,
    requestTimeoutMs: positiveInt(env.EVOLUTION_REQUEST_TIMEOUT_MS, 15_000),
  };
}

export function isEvolutionConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return readEvolutionConfig(env) !== null;
}
