/**
 * Caminhos do Better Auth expostos por HTTP em /api/auth. Todo o resto responde 404.
 *
 * Por quê: o app não tem cliente Better Auth no navegador. Cadastro, login,
 * convites e mudanças de membro passam por Server Actions e wrappers auditados
 * (com o limitador em Postgres). Uma allowlist não abre buracos quando um
 * upgrade do Better Auth adiciona endpoints; uma blocklist abriria.
 */
export const AUTH_HTTP_ALLOWLIST: ReadonlySet<string> = new Set([
  '/ok',
  '/get-session',
  '/sign-out',
]);

const PREFIX = '/api/auth';

export function isAllowedAuthPath(pathname: string): boolean {
  if (!pathname.startsWith(PREFIX)) return false;
  const rest = pathname.slice(PREFIX.length).replace(/\/+$/, '');
  return AUTH_HTTP_ALLOWLIST.has(rest);
}
