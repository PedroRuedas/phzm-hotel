/**
 * Busca do id de usuário pelo e-mail, para preencher `PLATFORM_ADMIN_USER_IDS`. Só para a CLI
 * `pnpm admin:id <email>` (conexão de dono): nunca é chamada pelo web.
 */

/** O mínimo de `pg.Client` que a busca usa (os testes passam o cliente do dono). */
export type UserLookupClient = {
  query<R extends Record<string, unknown>>(text: string, values: unknown[]): Promise<{ rows: R[] }>;
};

/** Id da conta com esse e-mail (sem diferença de maiúsculas), ou `null` se não existe. */
export async function findUserIdByEmail(
  client: UserLookupClient,
  email: string,
): Promise<string | null> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  const { rows } = await client.query<{ id: string }>(
    `select id from "user" where lower(email) = $1 limit 2`,
    [normalized],
  );
  return rows.length === 1 ? rows[0]!.id : null;
}
