import { describe, expect, it } from 'vitest';

import { publicClientIpFrom } from '@/server/http/client-ip';

function h(init: Record<string, string>): Headers {
  return new Headers(init);
}

describe('publicClientIpFrom', () => {
  it('x-forwarded-for com vários itens forjados: vale o da direita (o do proxy)', () => {
    expect(publicClientIpFrom(h({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 203.0.113.7' }))).toBe(
      '203.0.113.7',
    );
    expect(publicClientIpFrom(h({ 'x-forwarded-for': ' 9.9.9.9 ,  198.51.100.2  ' }))).toBe(
      '198.51.100.2',
    );
  });

  it('x-real-ip tem precedência sobre o x-forwarded-for', () => {
    expect(
      publicClientIpFrom(h({ 'x-real-ip': ' 198.51.100.9 ', 'x-forwarded-for': '1.1.1.1' })),
    ).toBe('198.51.100.9');
  });

  it('valor longo demais é cortado em 64 caracteres', () => {
    const long = 'a'.repeat(200);
    expect(publicClientIpFrom(h({ 'x-real-ip': long }))).toBe('a'.repeat(64));
    expect(publicClientIpFrom(h({ 'x-forwarded-for': `1.1.1.1, ${long}` }))).toBe('a'.repeat(64));
  });

  it("sem cabeçalho (ou vazio) → 'unknown'", () => {
    expect(publicClientIpFrom(h({}))).toBe('unknown');
    expect(publicClientIpFrom(h({ 'x-real-ip': '  ', 'x-forwarded-for': ' , ' }))).toBe('unknown');
  });
});
