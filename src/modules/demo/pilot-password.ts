/** Senha documentada do dono do piloto: só vale contra um banco nesta máquina. */
export const PILOT_DEV_PASSWORD = 'lider-phzm-2026';

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** O host da URL do banco é esta máquina (localhost, 127.0.0.1 ou ::1)? URL inválida: não. */
export function isLocalDatabaseUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Senha do dono do piloto. Produção exige `--force` e `SEED_PILOT_PASSWORD`. Fora dela, o
 * padrão documentado só vale se todos os bancos alvo forem locais: um banco remoto (staging,
 * por exemplo, com NODE_ENV de desenvolvimento) exige a senha do ambiente.
 */
export function resolvePilotPassword(input: {
  nodeEnv: string | undefined;
  force: boolean;
  envPassword: string | undefined;
  databaseUrls: ReadonlyArray<string | undefined>;
}): string {
  const fromEnv = input.envPassword?.trim();
  if (input.nodeEnv === 'production') {
    if (!input.force) {
      throw new Error('Recusado: NODE_ENV=production. Use --force se for mesmo o que você quer.');
    }
    if (!fromEnv) throw new Error('Em produção, defina SEED_PILOT_PASSWORD.');
  }
  if (fromEnv) return fromEnv;
  if (!input.databaseUrls.every(isLocalDatabaseUrl)) {
    throw new Error(
      `Banco fora desta máquina: defina SEED_PILOT_PASSWORD (a senha padrão ${PILOT_DEV_PASSWORD} só vale com banco local).`,
    );
  }
  return PILOT_DEV_PASSWORD;
}
