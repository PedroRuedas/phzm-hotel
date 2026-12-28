/**
 * Fase 6B, Tarefa 11: o reaceite dos termos é por página (o layout do Next 16 não roda de novo na
 * navegação). Todo `page.tsx` do painel chama `redirectIfTermsPending(`, menos `assinatura` e a
 * própria `termos-atualizados` (sem laço). Uma página nova sem a chamada faz este teste falhar.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const TENANT_APP = path.resolve(__dirname, '../../src/app/(app)/[tenantSlug]');
const EXEMPT = ['assinatura', 'termos-atualizados'];

type PageFile = { rel: string; source: string };

function pagesOnDisk(dir = TENANT_APP, prefix = ''): PageFile[] {
  const found: PageFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...pagesOnDisk(full, `${prefix}${entry.name}/`));
    else if (entry.isFile() && entry.name === 'page.tsx') {
      found.push({ rel: `${prefix}page.tsx`, source: readFileSync(full, 'utf8') });
    }
  }
  return found.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** As páginas fora das exceções que não chamam o portão dos termos. */
function pagesMissingGate(pages: PageFile[]): string[] {
  return pages
    .filter((p) => !EXEMPT.some((segment) => p.rel.split('/')[0] === segment))
    .filter((p) => !p.source.includes('redirectIfTermsPending('))
    .map((p) => p.rel);
}

describe('portão dos termos nas páginas do painel', () => {
  const pages = pagesOnDisk();

  it('acha as páginas do painel (inclusive as exceções)', () => {
    const rels = pages.map((p) => p.rel);
    expect(rels).toContain('mapa/page.tsx');
    expect(rels).toContain('reservas/[code]/dados/imprimir/page.tsx');
    expect(rels).toContain('assinatura/page.tsx');
    expect(rels).toContain('termos-atualizados/page.tsx');
    expect(pages.length).toBeGreaterThanOrEqual(16);
  });

  it('todo page.tsx fora de assinatura e termos-atualizados chama redirectIfTermsPending(', () => {
    expect(pagesMissingGate(pages)).toEqual([]);
  });

  it('as exceções não chamam o portão (evita laço de redirecionamento)', () => {
    for (const page of pages.filter((p) => EXEMPT.includes(p.rel.split('/')[0]!))) {
      expect(page.source, page.rel).not.toContain('redirectIfTermsPending(');
    }
  });

  it('uma página nova sem a chamada é apontada', () => {
    const fake = { rel: 'nova-aba/page.tsx', source: 'export default async function P() {}' };
    expect(pagesMissingGate([...pages, fake])).toEqual(['nova-aba/page.tsx']);
  });

  it('em imprimir, o portão vem antes do load() que audita guest.exported', () => {
    const source = pages.find((p) => p.rel === 'reservas/[code]/dados/imprimir/page.tsx')!.source;
    const body = source.slice(source.indexOf('export default'));
    expect(body.indexOf('redirectIfTermsPending(')).toBeGreaterThan(-1);
    expect(body.indexOf('redirectIfTermsPending(')).toBeLessThan(body.indexOf('await load('));
  });
});
