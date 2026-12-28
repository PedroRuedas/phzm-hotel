import { appUrlIsLocal } from '@/server/http/local-app-url';

/**
 * Uma versão dos Termos de uso e da Política de privacidade (versão única para os dois: um
 * aceite cobre os dois textos). `summary` é o resumo do que mudou, para a tela de reaceite e o
 * e-mail (3 a 5 linhas).
 */
export interface TermsVersion {
  version: string;
  /** A partir de quando vale. */
  effectiveAt: Date;
  /** Quando foi publicada (o aviso prévio conta daqui): `effectiveAt − publishedAt ≥ 15 dias`. */
  publishedAt: Date;
  summary: string[];
}

/** Aviso mínimo entre a publicação e a vigência de uma versão nova (spec §5.8). */
export const TERMS_NOTICE_DAYS = 15;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Meia-noite de São Paulo (UTC−3, sem horário de verão) do dia dado. */
function midnightSaoPaulo(isoDate: string): Date {
  return new Date(`${isoDate}T03:00:00.000Z`);
}

const PUBLISHED_2026_12_22 = midnightSaoPaulo('2026-12-23');

/**
 * Versões reais, em ordem estritamente crescente de `effectiveAt` (teste unitário). Publicar uma
 * versão nova é acrescentar uma entrada aqui, com os textos em `src/content/legal/` e o registro
 * em `src/content/legal/registry.ts`: o `billing.tick` avisa os hotéis durante o aviso prévio.
 */
export const REAL_TERMS_VERSIONS: readonly TermsVersion[] = [
  {
    version: '2026-12-18',
    effectiveAt: midnightSaoPaulo('2026-12-18'),
    publishedAt: midnightSaoPaulo('2026-12-18'),
    summary: [
      'Primeira versão dos Termos de uso e da Política de privacidade.',
      'Teste grátis, planos e pagamento da assinatura por Pix.',
      'Atraso, restrição e suspensão da conta por etapas.',
    ],
  },
  {
    version: '2026-12-22',
    // Dia previsto do merge do PR 3; conferido no gate da Tarefa 12 (aviso real de 15 dias).
    publishedAt: PUBLISHED_2026_12_22,
    effectiveAt: new Date(PUBLISHED_2026_12_22.getTime() + TERMS_NOTICE_DAYS * DAY_MS),
    summary: [
      'A privacidade lista os operadores reais: Oracle Cloud, Cloudflare, Resend, Sentry e Mercado Pago, e Meta (WhatsApp) e a API da FNRH a partir da ativação.',
      'Explica a transferência internacional de dados (Sentry, Resend e Cloudflare ficam fora do Brasil).',
      'A Railway saiu da lista: o sistema não é mais hospedado lá.',
      'Traz o e-mail de contato do encarregado de dados.',
    ],
  },
];

/**
 * `TERMS_E2E_VERSION=1` só vale com `APP_URL` local (o `next start` do Playwright), a mesma trava
 * do `MP_FAKE` e do `EMAIL_CONSOLE`. Num endereço público é ignorada.
 */
export function termsE2eEnabled(raw: Record<string, string | undefined> = process.env): boolean {
  return raw.TERMS_E2E_VERSION?.trim() === '1' && appUrlIsLocal(raw);
}

/**
 * A lista usada pelo app: as versões reais e, no E2E, uma versão `e2e` no fim, vigente desde a
 * carga do módulo − 1 dia, com os textos da mais nova. Ela permite testar o reaceite sem depender
 * da data real.
 */
export function buildTermsVersions(
  raw: Record<string, string | undefined> = process.env,
  loadedAt: Date = new Date(),
): readonly TermsVersion[] {
  if (!termsE2eEnabled(raw)) return REAL_TERMS_VERSIONS;
  const newest = REAL_TERMS_VERSIONS[REAL_TERMS_VERSIONS.length - 1]!;
  const at = new Date(loadedAt.getTime() - DAY_MS);
  return [
    ...REAL_TERMS_VERSIONS,
    { version: 'e2e', effectiveAt: at, publishedAt: at, summary: newest.summary },
  ];
}

/** Ordenada por `effectiveAt` (a `e2e`, quando existe, fica no fim). */
export const TERMS_VERSIONS: readonly TermsVersion[] = buildTermsVersions();

function currentIndex(now: Date): number {
  for (let i = TERMS_VERSIONS.length - 1; i >= 0; i--) {
    if (TERMS_VERSIONS[i]!.effectiveAt.getTime() <= now.getTime()) return i;
  }
  // Antes da primeira versão (só em testes com datas antigas): vale a primeira.
  return 0;
}

/** A vigente: a de maior índice com `effectiveAt <= now`. */
export function currentTermsVersion(now: Date): TermsVersion {
  return TERMS_VERSIONS[currentIndex(now)]!;
}

/**
 * A próxima anunciada: a primeira entrada depois do índice da vigente com `effectiveAt > now`.
 * Nunca uma de índice menor (no E2E a `e2e` fica depois de todas, então não há próxima).
 */
export function upcomingTermsVersion(now: Date): TermsVersion | null {
  for (let i = currentIndex(now) + 1; i < TERMS_VERSIONS.length; i++) {
    const entry = TERMS_VERSIONS[i]!;
    if (entry.effectiveAt.getTime() > now.getTime()) return entry;
  }
  return null;
}

/** Posição da versão na lista; −1 se desconhecida (ou nula). */
export function termsVersionIndex(version: string | null): number {
  if (version === null) return -1;
  return TERMS_VERSIONS.findIndex((entry) => entry.version === version);
}

/** A entrada da versão, ou `null` se desconhecida. */
export function findTermsVersion(version: string): TermsVersion | null {
  return TERMS_VERSIONS.find((entry) => entry.version === version) ?? null;
}
