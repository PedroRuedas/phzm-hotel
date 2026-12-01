const UTC_SESSION_OPTION = '-c TimeZone=UTC';

/**
 * Devolve a URL com `options=-c TimeZone=UTC`, para toda sessão abrir em UTC.
 *
 * O @prisma/adapter-pg 7.x envia Date como texto sem fuso (`2026-12-31 12:00:00`),
 * que o Postgres interpreta no fuso da sessão, e relê timestamptz trocando o
 * offset impresso por `+00:00`. Só acerta o instante com a sessão em UTC
 * (prisma/orm#28629). Vai na URL, e não na config do Pool, porque o `pg` deixa o
 * `options` da URL substituir o da config; um `options` já presente é mantido e
 * o TimeZone vem por último, que é o que vale.
 */
export function withUtcSession(url: string): string {
  const parsed = new URL(url);
  const existing = parsed.searchParams.get('options');
  parsed.searchParams.set(
    'options',
    existing ? `${existing} ${UTC_SESSION_OPTION}` : UTC_SESSION_OPTION,
  );
  return parsed.toString();
}
