const MAX_SLUG_LENGTH = 48;

const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'api',
  'app',
  'painel',
  'entrar',
  'cadastro',
  'admin',
  'ical',
  'webhooks',
  '_next',
  'static',
  'planos',
  'privacidade',
  'termos',
  // Rotas de topo existentes ou previstas (um hotel com esse slug ficaria inalcançável).
  'convite',
  // Esqueci minha senha (Fase 6B).
  'esqueci-senha',
  'redefinir-senha',
  'conta',
  'ajuda',
  'suporte',
  'login',
  'signup',
  'www',
  'health',
  'robots',
  'sitemap',
  'reservas',
  // Página pública de reservas do hotel (`/reservar/<slug>`).
  'reservar',
  // Pré-check-in do hóspede (`/pre-checkin/<token>`).
  'pre-checkin',
  'r',
  'p',
  // Arquivos de metadados do Next (`icon.tsx` etc.) viram rotas de topo.
  'icon',
  'apple-icon',
  'opengraph-image',
  'twitter-image',
  'manifest',
]);

/** Minúsculas, sem acento, só `a-z0-9` e hífens simples, até 48 caracteres. */
export function slugify(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, '');
}

const SLUG_FORMAT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Formato de slug de hotel (o que `slugify` produz). Valida entrada externa antes de consultar. */
export function isSlugFormat(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_SLUG_LENGTH && SLUG_FORMAT.test(value);
}

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug);
}
