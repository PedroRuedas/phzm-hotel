import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { verifyMpSignature } from '@/modules/payments/mp/signature';

const SECRET = 'segredo-de-teste';
const NOW = new Date('2026-12-09T12:00:00.000Z');

function sign(manifest: string, secret = SECRET): string {
  return createHmac('sha256', secret).update(manifest).digest('hex');
}

function header(ts: number, manifest: string, secret = SECRET): string {
  return `ts=${ts},v1=${sign(manifest, secret)}`;
}

describe('verifyMpSignature', () => {
  const ts = NOW.getTime() - 1_000;

  it('aceita uma assinatura válida (manifest id;request-id;ts)', () => {
    const manifest = `id:123456;request-id:req-1;ts:${ts};`;
    expect(
      verifyMpSignature({
        xSignature: header(ts, manifest),
        xRequestId: 'req-1',
        dataId: '123456',
        secret: SECRET,
        now: NOW,
      }),
    ).toBe(true);
  });

  it('aceita ts em segundos usando o valor original no HMAC', () => {
    const seconds = ts / 1000;
    expect(
      verifyMpSignature({
        xSignature: header(seconds, `id:123456;request-id:req-1;ts:${seconds};`),
        xRequestId: 'req-1',
        dataId: '123456',
        secret: SECRET,
        now: NOW,
      }),
    ).toBe(true);
    expect(
      verifyMpSignature({
        xSignature: header(seconds, `id:123456;request-id:req-1;ts:${ts};`),
        xRequestId: 'req-1',
        dataId: '123456',
        secret: SECRET,
        now: NOW,
      }),
    ).toBe(false);
  });

  it.each([-360, 360])('rejeita ts em segundos fora da janela (%i s)', (delta) => {
    const seconds = NOW.getTime() / 1000 + delta;
    expect(
      verifyMpSignature({
        xSignature: header(seconds, `id:123456;request-id:req-1;ts:${seconds};`),
        xRequestId: 'req-1',
        dataId: '123456',
        secret: SECRET,
        now: NOW,
      }),
    ).toBe(false);
  });

  it('rejeita com o segredo errado', () => {
    const manifest = `id:123456;request-id:req-1;ts:${ts};`;
    expect(
      verifyMpSignature({
        xSignature: header(ts, manifest, 'outro'),
        xRequestId: 'req-1',
        dataId: '123456',
        secret: SECRET,
        now: NOW,
      }),
    ).toBe(false);
  });

  it('rejeita um id diferente do assinado', () => {
    const manifest = `id:123456;request-id:req-1;ts:${ts};`;
    expect(
      verifyMpSignature({
        xSignature: header(ts, manifest),
        xRequestId: 'req-1',
        dataId: '999',
        secret: SECRET,
        now: NOW,
      }),
    ).toBe(false);
  });

  it('rejeita um ts de 6 minutos atrás (e de 6 minutos à frente)', () => {
    for (const delta of [-6 * 60_000, 6 * 60_000]) {
      const old = NOW.getTime() + delta;
      const manifest = `id:123456;request-id:req-1;ts:${old};`;
      expect(
        verifyMpSignature({
          xSignature: header(old, manifest),
          xRequestId: 'req-1',
          dataId: '123456',
          secret: SECRET,
          now: NOW,
        }),
      ).toBe(false);
    }
  });

  it('sem x-request-id o manifest omite essa parte e ainda verifica', () => {
    const manifest = `id:123456;ts:${ts};`;
    expect(
      verifyMpSignature({
        xSignature: header(ts, manifest),
        xRequestId: null,
        dataId: '123456',
        secret: SECRET,
        now: NOW,
      }),
    ).toBe(true);
  });

  it('sem data.id o manifest omite o id', () => {
    const manifest = `request-id:req-1;ts:${ts};`;
    expect(
      verifyMpSignature({
        xSignature: header(ts, manifest),
        xRequestId: 'req-1',
        dataId: null,
        secret: SECRET,
        now: NOW,
      }),
    ).toBe(true);
  });

  it('rejeita cabeçalho ausente, malformado ou sem v1/ts', () => {
    const base = { xRequestId: 'req-1', dataId: '1', secret: SECRET, now: NOW };
    expect(verifyMpSignature({ ...base, xSignature: null })).toBe(false);
    expect(verifyMpSignature({ ...base, xSignature: '' })).toBe(false);
    expect(verifyMpSignature({ ...base, xSignature: 'lixo' })).toBe(false);
    expect(verifyMpSignature({ ...base, xSignature: `ts=${ts}` })).toBe(false);
    expect(verifyMpSignature({ ...base, xSignature: 'v1=abcd' })).toBe(false);
    expect(verifyMpSignature({ ...base, xSignature: `ts=abc,v1=${'0'.repeat(64)}` })).toBe(false);
  });

  it('rejeita v1 de tamanho diferente sem lançar', () => {
    expect(
      verifyMpSignature({
        xSignature: `ts=${ts},v1=abc`,
        xRequestId: 'req-1',
        dataId: '1',
        secret: SECRET,
        now: NOW,
      }),
    ).toBe(false);
  });
});
