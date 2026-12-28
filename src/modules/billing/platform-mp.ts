/**
 * Mercado Pago da conta da plataforma (Phzm), que recebe a assinatura dos hotéis (D2). Nunca o
 * token OAuth de um hotel: o dinheiro da assinatura não se mistura com o do hotel.
 *
 * - `MP_FAKE=1` (com a mesma trava de `APP_URL` local de `getMpClient`): o `FakeMp` do processo;
 * - `MP_PLATFORM_ACCESS_TOKEN`: o cliente HTTP, sem as credenciais OAuth do app;
 * - senão `null`: a página "Assinatura" usa a confirmação manual.
 *
 * O ambiente é lido a cada chamada (não pelo `getEnv` em cache), para os testes ligarem e
 * desligarem o token. O token nunca vai para log, audit ou cliente.
 */
import type { MpClient } from '@/modules/payments/mp/client';
import { getProcessFakeMp } from '@/modules/payments/mp/get-client';
import { HttpMpClient } from '@/modules/payments/mp/http-client';

export type PlatformMp = { client: MpClient; accessToken: string };

/** Token que o `FakeMp` recebe nas chamadas da plataforma (distingue das chamadas de hotel). */
export const FAKE_PLATFORM_TOKEN = 'FAKE-PLATFORM-AT';

let override: PlatformMp | null | undefined;
let http: { token: string; client: HttpMpClient } | null = null;

/** Cliente e token da conta da plataforma, ou `null` (modo manual). */
export function getPlatformMp(): PlatformMp | null {
  if (override !== undefined) return override;
  const fake = getProcessFakeMp();
  if (fake) return { client: fake, accessToken: FAKE_PLATFORM_TOKEN };
  const token = process.env.MP_PLATFORM_ACCESS_TOKEN?.trim();
  if (!token) return null;
  if (http?.token !== token) http = { token, client: new HttpMpClient() };
  return { client: http.client, accessToken: token };
}

/**
 * O bloco "Pagar no cartão" aparece e a ativação nova é aceita (spec 6B §5.1). A flag controla só
 * a ativação: sync, webhook, varredura, troca de plano e cancelamento dependem só da plataforma.
 */
export function cardAvailable(): boolean {
  return process.env.MP_PLATFORM_CARD_ENABLED === '1' && getPlatformMp() !== null;
}

export function getPlatformMpClient(): MpClient | null {
  return getPlatformMp()?.client ?? null;
}

export function platformAccessToken(): string | null {
  return getPlatformMp()?.accessToken ?? null;
}

/** Só para testes: um cliente fixo, `null` (sem plataforma) ou `undefined` (volta ao padrão). */
export function setPlatformMpForTests(value: PlatformMp | null | undefined): void {
  override = value;
}
