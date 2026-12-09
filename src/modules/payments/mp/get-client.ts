import { getEnv } from '@/env';

import type { MpClient } from './client';
import { FakeMp } from './fake-client';
import { HttpMpClient } from './http-client';

let override: MpClient | null = null;
let fake: FakeMp | null = null;
let http: HttpMpClient | null = null;

/** O `FakeMp` do processo quando `MP_FAKE=1` fora de produção; senão `null`. */
export function getProcessFakeMp(): FakeMp | null {
  if (process.env.MP_FAKE !== '1' || process.env.NODE_ENV === 'production') return null;
  fake ??= new FakeMp();
  return fake;
}

/**
 * Cliente do Mercado Pago do processo: o injetado por `setMpClientForTests`, o `FakeMp` do
 * processo (`MP_FAKE=1`, nunca em produção) ou o `HttpMpClient` real, que exige as credenciais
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
