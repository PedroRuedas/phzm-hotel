/**
 * Cliente da FNRH do processo (spec Fase 5B §5.3.2), no molde do `getWhatsAppClient()`: o
 * ambiente é lido a cada chamada, para os testes ligarem e desligarem. Ordem:
 *
 * - o injetado por `setFnrhClientForTests`;
 * - `FNRH_FAKE=1` (trava `fakeAllowed`, nunca num endereço público): o `FakeFnrh` do processo;
 * - `FNRH_BASE_URL` (https): o `HttpFnrhClient`;
 * - senão `null` ("Envio ao governo não disponível neste servidor").
 *
 * A credencial é de cada hotel (no banco, cifrada), nunca do ambiente.
 */
import { fakeAllowed } from '@/env';

import type { FnrhClient } from './client';
import { FakeFnrh } from './fake-client';
import { HttpFnrhClient } from './http-client';

let override: FnrhClient | null = null;
let fake: FakeFnrh | null = null;
let http: HttpFnrhClient | null = null;

/** `FNRH_BASE_URL` válida (https), sem barra no fim. Senão `null`. */
function baseUrl(): string | null {
  const raw = process.env.FNRH_BASE_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? raw.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

/** O `FakeFnrh` do processo quando `FNRH_FAKE=1` vale (`fakeAllowed`). Senão `null`. */
export function getProcessFakeFnrh(): FakeFnrh | null {
  if (!fakeAllowed('FNRH_FAKE')) return null;
  // Ids por processo: depois de reiniciar o servidor, o fake não repete ids já gravados.
  fake ??= new FakeFnrh((Date.now() % 1_000_000_000) * 1000);
  return fake;
}

export function getFnrhClient(): FnrhClient | null {
  if (override) return override;
  const processFake = getProcessFakeFnrh();
  if (processFake) return processFake;
  const url = baseUrl();
  if (!url) return null;
  if (http?.baseUrl !== url) http = new HttpFnrhClient(url);
  return http;
}

/** `FNRH_BASE_URL` presente ou o fake ligado (§5.3.2). */
export function fnrhAvailable(): boolean {
  return getFnrhClient() !== null;
}

/** Homologação ou produção pelo host da URL (`hom-...serpro.gov.br` é homologação). */
function environmentOf(url: string): 'homologacao' | 'producao' {
  return new URL(url).hostname.startsWith('hom') ? 'homologacao' : 'producao';
}

/** Ambiente que a tela mostra; `null` sem FNRH no servidor. */
export function fnrhEnvironment(): 'homologacao' | 'producao' | 'fake' | null {
  const client = getFnrhClient();
  if (!client) return null;
  if (client instanceof HttpFnrhClient) return environmentOf(client.baseUrl);
  return 'fake';
}

/** Só para testes: `null` volta ao padrão. */
export function setFnrhClientForTests(client: FnrhClient | null): void {
  override = client;
}
