const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * `APP_URL` aponta para esta máquina (o `next start` do E2E roda com NODE_ENV=production).
 * É a trava das chaves de teste (`MP_FAKE`, `EMAIL_CONSOLE`): num endereço público, elas são
 * ignoradas.
 */
export function appUrlIsLocal(raw: Record<string, string | undefined> = process.env): boolean {
  const url = raw.APP_URL?.trim();
  if (!url) return false;
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}
