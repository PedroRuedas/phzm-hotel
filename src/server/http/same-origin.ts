/** A requisição não veio de uma página do próprio app (a rota responde 403 sem tocar no banco). */
export class CrossOriginError extends Error {
  constructor() {
    super('Requisição de outra origem.');
    this.name = 'CrossOriginError';
  }
}

/**
 * Conferência de origem dos route handlers do painel que escrevem ou têm efeito (upload e
 * visualização de documento), que não ganham a das Server Actions. Passa quando o `Origin` é
 * o do `APP_URL`, ou quando não há `Origin` e o navegador diz `Sec-Fetch-Site: same-origin`
 * (GET de mesma origem não manda `Origin`). `Sec-Fetch-Site: cross-site` sempre lança.
 * Lê o `APP_URL` a cada chamada.
 */
export function assertSameOrigin(request: Request): void {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite === 'cross-site') throw new CrossOriginError();

  const origin = request.headers.get('origin');
  if (origin !== null) {
    if (origin !== appOrigin()) throw new CrossOriginError();
    return;
  }
  if (fetchSite !== 'same-origin') throw new CrossOriginError();
}

function appOrigin(): string | null {
  const raw = process.env.APP_URL?.trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}
