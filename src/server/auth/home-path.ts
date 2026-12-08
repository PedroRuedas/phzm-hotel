import { listMyTenants, requireSession } from './session';

/** Para onde mandar quem já tem sessão: o primeiro hotel, ou null (sem sessão ou sem hotel). */
export async function currentHomePath(requestHeaders: Headers): Promise<string | null> {
  let userId: string;
  try {
    ({ userId } = await requireSession(requestHeaders));
  } catch {
    return null;
  }
  const [first] = await listMyTenants(userId);
  return first ? `/painel/${first.slug}` : null;
}
