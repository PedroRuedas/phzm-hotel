import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { legalComponent } from '@/content/legal/registry';
import {
  REAL_TERMS_VERSIONS,
  TERMS_NOTICE_DAYS,
  TERMS_VERSIONS,
  buildTermsVersions,
  currentTermsVersion,
  termsVersionIndex,
  upcomingTermsVersion,
} from '@/modules/billing/terms';

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCAL = { APP_URL: 'http://localhost:3000' };
const PUBLIC = { APP_URL: 'https://phzm.com.br' };

function entry(version: string) {
  const found = REAL_TERMS_VERSIONS.find((v) => v.version === version);
  if (!found) throw new Error(`versão ${version} ausente`);
  return found;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('versões dos termos', () => {
  it('no meio do aviso: vigente 2026-12-18, próxima 2026-12-22', () => {
    const now = new Date('2026-12-20T12:00:00Z');
    expect(currentTermsVersion(now).version).toBe('2026-12-18');
    expect(upcomingTermsVersion(now)?.version).toBe('2026-12-22');
  });

  it('um minuto depois da vigência da 2026-12-22: vigente ela, sem próxima', () => {
    const now = new Date(entry('2026-12-22').effectiveAt.getTime() + 60_000);
    expect(currentTermsVersion(now).version).toBe('2026-12-22');
    expect(upcomingTermsVersion(now)).toBeNull();
  });

  it('no instante exato da vigência a versão nova já vale', () => {
    const now = entry('2026-12-22').effectiveAt;
    expect(currentTermsVersion(now).version).toBe('2026-12-22');
    expect(upcomingTermsVersion(now)).toBeNull();
  });

  it(`a última versão real tem aviso de pelo menos ${TERMS_NOTICE_DAYS} dias`, () => {
    const last = REAL_TERMS_VERSIONS[REAL_TERMS_VERSIONS.length - 1]!;
    expect(last.effectiveAt.getTime() - last.publishedAt.getTime()).toBeGreaterThanOrEqual(
      TERMS_NOTICE_DAYS * DAY_MS,
    );
  });

  it('as versões reais são estritamente crescentes em effectiveAt e têm nomes únicos', () => {
    for (let i = 1; i < REAL_TERMS_VERSIONS.length; i++) {
      expect(REAL_TERMS_VERSIONS[i]!.effectiveAt.getTime()).toBeGreaterThan(
        REAL_TERMS_VERSIONS[i - 1]!.effectiveAt.getTime(),
      );
    }
    const names = REAL_TERMS_VERSIONS.map((v) => v.version);
    expect(new Set(names).size).toBe(names.length);
  });

  it('o resumo de cada versão tem de 3 a 5 linhas, nenhuma vazia', () => {
    for (const version of TERMS_VERSIONS) {
      expect(version.summary.length).toBeGreaterThanOrEqual(3);
      expect(version.summary.length).toBeLessThanOrEqual(5);
      for (const line of version.summary) expect(line.trim()).not.toBe('');
    }
  });

  it('termsVersionIndex: posição na lista, −1 para desconhecida ou nula', () => {
    expect(termsVersionIndex('2026-12-18')).toBe(0);
    expect(termsVersionIndex('2026-12-22')).toBe(1);
    expect(termsVersionIndex('1999-01-01')).toBe(-1);
    expect(termsVersionIndex(null)).toBe(-1);
  });

  it('legalComponent existe para toda versão e para os dois textos', () => {
    for (const { version } of TERMS_VERSIONS) {
      expect(legalComponent('termos', version)).not.toBeNull();
      expect(legalComponent('privacidade', version)).not.toBeNull();
    }
    expect(legalComponent('termos', 'nao-existe')).toBeNull();
    expect(legalComponent('termos', 'toString')).toBeNull();
  });

  it('a privacidade 2026-12-18 é o texto publicado em produção (com o Resend do PR #11), e a 2026-12-22 continua citando o Resend', () => {
    const text = (version: string) =>
      renderToStaticMarkup(createElement(legalComponent('privacidade', version)!));
    expect(text('2026-12-18')).toContain(
      '<li>Resend: envia os e-mails transacionais do sistema, como convites de equipe e ' +
        'comunicações operacionais, e recebe apenas os dados necessários para o envio ' +
        '(endereço de e-mail e conteúdo da mensagem).</li>',
    );
    expect(text('2026-12-22')).toContain('Resend: envio dos e-mails transacionais do sistema');
  });
});

describe('versão e2e (TERMS_E2E_VERSION)', () => {
  it('sem a variável, nenhuma versão e2e', () => {
    expect(buildTermsVersions({ ...LOCAL }).map((v) => v.version)).not.toContain('e2e');
    expect(TERMS_VERSIONS.map((v) => v.version)).not.toContain('e2e');
  });

  it('com a variável e APP_URL público, também nenhuma', () => {
    const list = buildTermsVersions({ ...PUBLIC, TERMS_E2E_VERSION: '1' });
    expect(list.map((v) => v.version)).not.toContain('e2e');
  });

  it('com a variável e APP_URL local, a e2e fica no fim, vigente desde a carga − 1 dia', () => {
    const loadedAt = new Date('2026-12-21T10:00:00Z');
    const list = buildTermsVersions({ ...LOCAL, TERMS_E2E_VERSION: '1' }, loadedAt);
    const last = list[list.length - 1]!;
    expect(last.version).toBe('e2e');
    expect(last.effectiveAt.toISOString()).toBe('2026-12-20T10:00:00.000Z');
    expect(last.summary).toEqual(REAL_TERMS_VERSIONS[REAL_TERMS_VERSIONS.length - 1]!.summary);
  });

  it('no módulo carregado com a variável: e2e é a vigente e não há próxima, mesmo antes da 2026-12-22', async () => {
    vi.stubEnv('APP_URL', LOCAL.APP_URL);
    vi.stubEnv('TERMS_E2E_VERSION', '1');
    // Relógio antes da vigência da 2026-12-22: a e2e (carga − 1 dia) já vale e a 2026-12-22,
    // de índice menor, nunca é a próxima.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    vi.resetModules();
    const terms = await import('@/modules/billing/terms');
    const registry = await import('@/content/legal/registry');
    const now = new Date();
    expect(terms.currentTermsVersion(now).version).toBe('e2e');
    expect(terms.upcomingTermsVersion(now)).toBeNull();
    expect(registry.legalComponent('termos', 'e2e')).not.toBeNull();
    expect(registry.legalComponent('privacidade', 'e2e')).not.toBeNull();
  });
});

describe('faixa das versões que não são a vigente', () => {
  it('anterior: de quando começou até a véspera da seguinte; próxima: a partir de quando vale', async () => {
    const { legalVersionNotice } = await import('@/components/legal/legal-document');
    const effective = entry('2026-12-22').effectiveAt;
    expect(effective.toISOString()).toBe('2027-01-07T03:00:00.000Z');
    const after = new Date(effective.getTime() + DAY_MS);
    expect(legalVersionNotice('2026-12-18', after)).toBe(
      'Versão anterior, vigente de 18/12/2026 a 06/01/2027.',
    );
    expect(legalVersionNotice('2026-12-22', after)).toBeNull();
    expect(legalVersionNotice('2026-12-22', new Date('2026-12-28T12:00:00Z'))).toBe(
      'Próxima versão, vigente a partir de 07/01/2027.',
    );
    expect(legalVersionNotice('nao-existe', after)).toBeNull();
  });
});
