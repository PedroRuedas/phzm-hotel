import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { verifyMetaSignature } from '@/modules/whatsapp/signature';

const SECRET = 'segredo-do-app-meta';
const BODY = new TextEncoder().encode('{"object":"whatsapp_business_account","entry":[]}');

function hex(body: Uint8Array, secret = SECRET): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

describe('verifyMetaSignature', () => {
  it('assinatura certa do corpo cru → true', () => {
    expect(verifyMetaSignature(BODY, `sha256=${hex(BODY)}`, SECRET)).toBe(true);
  });

  it('hex em maiúsculas também vale', () => {
    expect(verifyMetaSignature(BODY, `sha256=${hex(BODY).toUpperCase()}`, SECRET)).toBe(true);
  });

  it('corpo com um byte a mais → false', () => {
    const other = new Uint8Array([...BODY, 0x20]);
    expect(verifyMetaSignature(other, `sha256=${hex(BODY)}`, SECRET)).toBe(false);
  });

  it('outro segredo → false', () => {
    expect(verifyMetaSignature(BODY, `sha256=${hex(BODY, 'outro')}`, SECRET)).toBe(false);
  });

  it('sem o prefixo sha256= → false', () => {
    expect(verifyMetaSignature(BODY, hex(BODY), SECRET)).toBe(false);
    expect(verifyMetaSignature(BODY, `sha1=${hex(BODY)}`, SECRET)).toBe(false);
  });

  it('tamanho diferente ou hex inválido → false, sem lançar', () => {
    expect(verifyMetaSignature(BODY, `sha256=${hex(BODY).slice(0, 62)}`, SECRET)).toBe(false);
    expect(verifyMetaSignature(BODY, `sha256=${hex(BODY)}00`, SECRET)).toBe(false);
    expect(verifyMetaSignature(BODY, `sha256=${'z'.repeat(64)}`, SECRET)).toBe(false);
    expect(verifyMetaSignature(BODY, 'sha256=', SECRET)).toBe(false);
  });

  it('cabeçalho ausente ou segredo vazio → false', () => {
    expect(verifyMetaSignature(BODY, null, SECRET)).toBe(false);
    expect(verifyMetaSignature(BODY, '', SECRET)).toBe(false);
    expect(verifyMetaSignature(BODY, `sha256=${hex(BODY, '')}`, '')).toBe(false);
  });
});
