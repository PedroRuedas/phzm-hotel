/**
 * Cliente da WhatsApp Cloud API do processo (número único do Phzm, D4), no molde do
 * `getPlatformMp()`: o ambiente é lido a cada chamada (não pelo `getEnv` em cache), para os
 * testes ligarem e desligarem. Ordem:
 *
 * - o injetado por `setWhatsAppClientForTests`;
 * - `WHATSAPP_FAKE=1` (trava `fakeAllowed`, nunca num endereço público): o `FakeWhatsApp` do
 *   processo;
 * - as quatro credenciais `WHATSAPP_*`: o `HttpWhatsAppClient`;
 * - senão `null` ("não configurado": os avisos vão só por e-mail).
 *
 * O token nunca vai para log, audit ou cliente.
 */
import { fakeAllowed } from '@/env';

import type { WhatsAppClient } from './client';
import { FAKE_SENDER_ID, FakeWhatsApp } from './fake-client';
import { HttpWhatsAppClient, type HttpWhatsAppConfig } from './http-client';

const DEFAULT_GRAPH_VERSION = 'v25.0';
const GRAPH_VERSION = /^v\d+\.\d+$/;

let override: WhatsAppClient | null = null;
let fake: FakeWhatsApp | null = null;
let http: { key: string; client: HttpWhatsAppClient } | null = null;

function read(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

/**
 * Configuração do cliente HTTP quando as quatro credenciais estão no ambiente (o `superRefine`
 * do env já recusa o grupo pela metade). O segredo do app e o verify token não entram no
 * cliente (são do webhook), mas sem eles o número não está pronto.
 */
function httpConfig(): HttpWhatsAppConfig | null {
  const phoneNumberId = read('WHATSAPP_PHONE_NUMBER_ID');
  const accessToken = read('WHATSAPP_ACCESS_TOKEN');
  if (!phoneNumberId || !accessToken) return null;
  if (!read('WHATSAPP_APP_SECRET') || !read('WHATSAPP_VERIFY_TOKEN')) return null;
  const version = read('WHATSAPP_GRAPH_VERSION');
  const graphVersion = version && GRAPH_VERSION.test(version) ? version : DEFAULT_GRAPH_VERSION;
  return { phoneNumberId, accessToken, graphVersion };
}

/** O `FakeWhatsApp` do processo quando `WHATSAPP_FAKE=1` vale (`fakeAllowed`). Senão `null`. */
export function getProcessFakeWhatsApp(): FakeWhatsApp | null {
  if (!fakeAllowed('WHATSAPP_FAKE')) return null;
  // Ids por processo: depois de reiniciar o servidor, o fake não repete `wamid` já gravados
  // (`message_log.provider_message_id` é único no banco inteiro).
  fake ??= new FakeWhatsApp((Date.now() % 1_000_000_000) * 1000);
  return fake;
}

export function getWhatsAppClient(): WhatsAppClient | null {
  if (override) return override;
  const processFake = getProcessFakeWhatsApp();
  if (processFake) return processFake;
  const cfg = httpConfig();
  if (!cfg) return null;
  const key = `${cfg.graphVersion}|${cfg.phoneNumberId}|${cfg.accessToken}`;
  if (http?.key !== key) http = { key, client: new HttpWhatsAppClient(cfg) };
  return http.client;
}

/** As quatro credenciais presentes ou o fake ligado (§5.5.1). */
export function whatsappConfigured(): boolean {
  return getWhatsAppClient() !== null;
}

/**
 * O `phone_number_id` que envia agora, gravado em `message_log.sender_id` (para o número por
 * hotel caber depois sem migração). `'FAKE'` com o fake; `null` sem WhatsApp.
 */
export function whatsappSenderId(): string | null {
  if (override) return override instanceof FakeWhatsApp ? FAKE_SENDER_ID : 'TEST';
  if (getProcessFakeWhatsApp()) return FAKE_SENDER_ID;
  return httpConfig()?.phoneNumberId ?? null;
}

/** Só para testes: `null` volta ao padrão. */
export function setWhatsAppClientForTests(client: WhatsAppClient | null): void {
  override = client;
}
