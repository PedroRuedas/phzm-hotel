/**
 * Barreira estrutural: todo pagamento que vira `APPROVED` em `src/modules` grava também a
 * data de aprovação (`approvedAt`) no mesmo objeto. Um caminho novo que esquecer a data
 * quebra este teste antes de chegar ao banco.
 *
 * Lê o fonte: cada `status: 'APPROVED'` está dentro de um objeto literal. Fica de fora quem
 * só filtra (dentro de um `where:`, inclusive num `OR: [...]`) e os poucos usos listados em
 * `NOT_PAYMENT_WRITES`, cada um com o motivo; a lista também é conferida, para não envelhecer.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const MODULES = join(ROOT, 'src', 'modules');

/** `arquivo` + trecho da linha: usos de `status: 'APPROVED'` que não gravam um pagamento. */
const NOT_PAYMENT_WRITES: ReadonlyArray<{ file: string; line: string; why: string }> = [
  {
    file: 'src/modules/reservations/balance.ts',
    line: "paidOf([{ kind: g.kind, status: 'APPROVED'",
    why: 'soma em memória, nada é gravado',
  },
  {
    file: 'src/modules/reservations/refunds.ts',
    line: "data: { status: 'APPROVED', decidedByUserId: userId",
    why: 'status da solicitação de reembolso (refund_request), não do pagamento',
  },
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** Índice do `{`/`[` aberto que contém `index` (ou -1). */
function enclosingOpen(src: string, index: number): number {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const ch = src[i];
    if (ch === '}' || ch === ']' || ch === ')') depth++;
    else if (ch === '{' || ch === '[' || ch === '(') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/** Índice do fechamento que casa com a abertura em `open`. */
function matchingClose(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return src.length;
}

/** Algum objeto que envolve `index` é o valor de uma chave `where:`. */
function insideWhere(src: string, index: number): boolean {
  for (let open = enclosingOpen(src, index); open >= 0; open = enclosingOpen(src, open)) {
    if (src[open] === '(') return false;
    if (/\bwhere\s*:\s*$/.test(src.slice(Math.max(0, open - 40), open))) return true;
  }
  return false;
}

interface Hit {
  file: string;
  lineText: string;
  lineNo: number;
  object: string;
}

function approvedHits(): Hit[] {
  return sourceFiles(MODULES).flatMap((path) => {
    const src = readFileSync(path, 'utf8');
    const file = relative(ROOT, path).replaceAll('\\', '/');
    const hits: Hit[] = [];
    for (const match of src.matchAll(/status\s*:\s*'APPROVED'/g)) {
      const index = match.index;
      if (insideWhere(src, index)) continue;
      const open = enclosingOpen(src, index);
      const object = src.slice(open, matchingClose(src, open) + 1);
      const lineStart = src.lastIndexOf('\n', index) + 1;
      const lineEnd = src.indexOf('\n', index);
      hits.push({
        file,
        lineText: src.slice(lineStart, lineEnd === -1 ? undefined : lineEnd),
        lineNo: src.slice(0, index).split('\n').length,
        object,
      });
    }
    return hits;
  });
}

function isAllowed(hit: Hit): boolean {
  return NOT_PAYMENT_WRITES.some((a) => a.file === hit.file && hit.lineText.includes(a.line));
}

describe('approvedAt em todo caminho de aprovação', () => {
  const hits = approvedHits();

  it('acha as gravações (o leitor do fonte não ficou cego)', () => {
    // desk, sinal, MP (aprova, sem quarto, valor divergente), estorno manual, estorno do MP.
    expect(hits.filter((h) => !isAllowed(h)).length).toBeGreaterThanOrEqual(7);
  });

  it("todo `status: 'APPROVED'` gravado leva `approvedAt` no mesmo objeto", () => {
    const missing = hits
      .filter((h) => !isAllowed(h) && !/\bapprovedAt\b/.test(h.object))
      .map((h) => `${h.file}:${h.lineNo}  ${h.lineText.trim()}`);
    expect(missing).toEqual([]);
  });

  it('cada exceção listada ainda existe no fonte', () => {
    for (const allowed of NOT_PAYMENT_WRITES) {
      expect(
        hits.some((h) => h.file === allowed.file && h.lineText.includes(allowed.line)),
        `${allowed.file}: ${allowed.line}`,
      ).toBe(true);
    }
  });
});
