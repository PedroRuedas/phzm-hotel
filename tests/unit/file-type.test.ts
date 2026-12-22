import { describe, expect, it } from 'vitest';

import { ACCEPTED_MIMES, detectFileType } from '@/modules/documents/file-type';

function bytes(head: number[], total = 32): Uint8Array {
  const out = new Uint8Array(Math.max(total, head.length));
  out.set(head);
  return out;
}

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

describe('detectFileType', () => {
  it('reconhece JPEG, PNG, WebP e PDF pelos bytes', () => {
    expect(detectFileType(bytes([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectFileType(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      'image/png',
    );
    expect(detectFileType(bytes([...ascii('RIFF'), 0x24, 0, 0, 0, ...ascii('WEBP')]))).toBe(
      'image/webp',
    );
    expect(detectFileType(bytes(ascii('%PDF-1.7')))).toBe('application/pdf');
  });

  it('recusa HEIC, RIFF que não é WebP e texto', () => {
    // ftypheic: caixa ISO BMFF do HEIC.
    expect(detectFileType(bytes([0, 0, 0, 0x18, ...ascii('ftypheic')]))).toBeNull();
    expect(detectFileType(bytes([...ascii('RIFF'), 0x24, 0, 0, 0, ...ascii('WAVE')]))).toBeNull();
    expect(detectFileType(bytes(ascii('<html>')))).toBeNull();
  });

  it('recusa buffer curto demais', () => {
    expect(detectFileType(new Uint8Array([0x89, 0x50, 0x4e]))).toBeNull();
    expect(detectFileType(new Uint8Array(ascii('RIFF')))).toBeNull();
    expect(detectFileType(new Uint8Array(0))).toBeNull();
  });

  it('ACCEPTED_MIMES lista os quatro tipos', () => {
    expect([...ACCEPTED_MIMES].sort()).toEqual(
      ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].sort(),
    );
  });
});
