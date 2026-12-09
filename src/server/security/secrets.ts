import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Falha ao cifrar ou abrir um segredo. A mensagem nunca traz o texto, o selo nem a chave. */
export class SecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretError';
  }
}

/** Lê a chave a cada chamada (rotação e testes): 32 bytes em base64. */
function key(): Buffer {
  const raw = process.env.PAYMENTS_ENCRYPTION_KEY?.trim();
  if (!raw) throw new SecretError('PAYMENTS_ENCRYPTION_KEY ausente');
  const buf = Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new SecretError('PAYMENTS_ENCRYPTION_KEY deve ter 32 bytes');
  return buf;
}

/** AES-256-GCM. Saída: base64 de `iv(12) | tag(16) | texto cifrado`. */
export function sealSecret(plain: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

/** Inverso de `sealSecret`. Lança `SecretError` se o selo foi alterado ou a chave é outra. */
export function openSecret(sealed: string): string {
  const raw = Buffer.from(sealed, 'base64');
  if (raw.length < IV_BYTES + TAG_BYTES) throw new SecretError('Segredo cifrado inválido');
  const decipher = createDecipheriv('aes-256-gcm', key(), raw.subarray(0, IV_BYTES));
  decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new SecretError('Não foi possível abrir o segredo cifrado');
  }
}
