/**
 * Limpa um evento do Sentry antes do envio (LGPD): o Sentry é um operador fora do Brasil e só
 * precisa do erro e de onde ele aconteceu, nunca de dados de hóspede ou de sessão.
 *
 * Remove cabeçalhos (cookies de sessão, IP do X-Forwarded-For), corpo, query string, cookies e o
 * usuário, e os breadcrumbs (URLs e logs do console podem levar dados pessoais). Troca o caminho real da requisição pelo padrão da rota: links de pré-check-in e de
 * pagamento levam um token no caminho.
 *
 * Mensagens de exceção: as do Prisma (`type` começando com `PrismaClient`) copiam os argumentos da
 * consulta (nome, telefone, e-mail), e mensagens longas costumam trazer payloads. As duas viram
 * `[removido]`; o tipo e a pilha ficam.
 */

const MAX_EXCEPTION_VALUE = 300;

interface ScrubbableEvent {
  request?: {
    url?: string;
    headers?: unknown;
    cookies?: unknown;
    data?: unknown;
    query_string?: unknown;
    env?: unknown;
  };
  user?: unknown;
  breadcrumbs?: unknown;
  contexts?: Record<string, Record<string, unknown> | undefined>;
  exception?: { values?: { type?: string; value?: string }[] };
}

export function scrubEvent<T extends ScrubbableEvent>(event: T): T {
  const nextjs = event.contexts?.nextjs;
  const routePath = typeof nextjs?.router_path === 'string' ? nextjs.router_path : undefined;

  if (event.request) {
    delete event.request.headers;
    delete event.request.cookies;
    delete event.request.data;
    delete event.request.query_string;
    delete event.request.env;
    if (event.request.url !== undefined) event.request.url = routePath ?? '[removido]';
  }
  delete event.user;
  delete event.breadcrumbs;
  if (nextjs && 'request_path' in nextjs) nextjs.request_path = routePath ?? '[removido]';
  for (const exception of event.exception?.values ?? []) {
    if (exception.value === undefined) continue;
    if (
      exception.type?.startsWith('PrismaClient') ||
      exception.value.length > MAX_EXCEPTION_VALUE
    ) {
      exception.value = '[removido]';
    }
  }
  return event;
}

/**
 * O que o SDK coleta (Sentry 11; o padrão é coletar quase tudo). Desliga usuário, cookies,
 * cabeçalhos, corpos, query string, consultas ao banco, filas e variáveis locais dos frames, que
 * podem conter CPF, e-mail ou documento de hóspede. O `scrubEvent` continua como segunda barreira.
 */
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};
