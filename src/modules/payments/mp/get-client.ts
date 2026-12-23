import { getEnv } from '@/env';
import { appUrlIsLocal } from '@/server/http/local-app-url';

import type { MpClient } from './client';
import { FakeMp } from './fake-client';
import { HttpMpClient } from './http-client';

let override: MpClient | null = null;
let fake: FakeMp | null = null;
let http: HttpMpClient | null = null;

/**
 * O `FakeMp` do processo quando `MP_FAKE=1` e o app não está no ar de verdade: fora de
 * produção, ou em produção só com `APP_URL` local (o build de produção que o E2E sobe).
 * Num endereço público, `MP_FAKE` é ignorado. Senão `null`.
 */
export function getProcessFakeMp(): FakeMp | null {
  if (process.env.MP_FAKE !== '1') return null;
  if (process.env.NODE_ENV === 'production' && !appUrlIsLocal()) return null;
  // Ids por processo: depois de reiniciar o servidor, o falso não repete ids já gravados
  // (`subscription_payment.provider_payment_id` é único no banco inteiro).
  // `autoAuthorizePreapproval`: o E2E roda noutro processo e não alcança este fake; o primeiro
  // `getPreapproval` simula o checkout do cartão concluído.
  fake ??= new FakeMp({
    idBase: (Date.now() % 1_000_000_000) * 1000,
    autoAuthorizePreapproval: true,
  });
  return fake;
}

/**
 * Cliente do Mercado Pago do processo: o injetado por `setMpClientForTests`, o `FakeMp` do
 * processo (`MP_FAKE=1`, nunca num endereço público) ou o `HttpMpClient` real, que exige as credenciais
 * OAuth do app no ambiente.
 */
export function getMpClient(): MpClient {
  if (override) return override;
  const processFake = getProcessFakeMp();
  if (processFake) return processFake;
  if (!http) {
    const env = getEnv();
    if (!env.MP_CLIENT_ID || !env.MP_CLIENT_SECRET) {
      throw new Error('Mercado Pago não configurado: defina MP_CLIENT_ID e MP_CLIENT_SECRET.');
    }
    http = new HttpMpClient({ clientId: env.MP_CLIENT_ID, clientSecret: env.MP_CLIENT_SECRET });
  }
  return http;
}

/** Só para testes: `null` volta ao padrão. */
export function setMpClientForTests(client: MpClient | null): void {
  override = client;
}
