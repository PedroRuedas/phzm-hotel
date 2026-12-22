import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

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

/**
 * Finalidade de uma chave derivada. Cada finalidade tem a sua chave: um selo feito para uma não
 * abre com outra.
 */
export type KeyPurpose = 'documents' | 'sensitive' | 'credentials' | 'messages' | 'lookup';

const BOUND_PREFIX = 'v1.';
const BYTES_VERSION = 0x01;

/**
 * Chave de 32 bytes derivada da chave mestra (`PAYMENTS_ENCRYPTION_KEY`) por HKDF-SHA256, com
 * `info = phzm/<finalidade>/v1`. Sem sal: a chave mestra já é aleatória.
 */
export function deriveKey(purpose: KeyPurpose): Buffer {
  return Buffer.from(hkdfSync('sha256', key(), Buffer.alloc(0), `phzm/${purpose}/v1`, 32));
}

function sealRaw(plain: Uint8Array, purpose: KeyPurpose, aad: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(purpose), iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function openRaw(raw: Uint8Array, purpose: KeyPurpose, aad: string): Buffer {
  if (raw.length < IV_BYTES + TAG_BYTES) throw new SecretError('Segredo cifrado inválido');
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(purpose), raw.subarray(0, IV_BYTES));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
  } catch {
    throw new SecretError('Não foi possível abrir o segredo cifrado');
  }
}

/**
 * AES-256-GCM com a chave da finalidade e um AAD que prende o selo à sua linha (ex.:
 * `<tenantId>:<guestId>`): copiado para outra linha ou outro hotel, não abre. Saída:
 * `v1.` + base64 de `iv(12) | tag(16) | texto cifrado`.
 */
export function sealBound(plain: string, purpose: KeyPurpose, aad: string): string {
  return BOUND_PREFIX + sealRaw(Buffer.from(plain, 'utf8'), purpose, aad).toString('base64');
}

/** Inverso de `sealBound`. Lança `SecretError` com AAD, finalidade ou versão diferentes. */
export function openBound(sealed: string, purpose: KeyPurpose, aad: string): string {
  if (!sealed.startsWith(BOUND_PREFIX)) throw new SecretError('Versão do selo desconhecida');
  const raw = Buffer.from(sealed.slice(BOUND_PREFIX.length), 'base64');
  return openRaw(raw, purpose, aad).toString('utf8');
}

/**
 * Cifra um arquivo com a chave `documents` e o AAD `<tenantId>:<documentId>`. Saída:
 * `0x01 | iv(12) | tag(16) | bytes cifrados` (o primeiro byte é a versão do esquema).
 */
export function sealBytes(bytes: Uint8Array, aad: string): Uint8Array {
  const sealed = sealRaw(bytes, 'documents', aad);
  const out = new Uint8Array(1 + sealed.length);
  out[0] = BYTES_VERSION;
  out.set(sealed, 1);
  return out;
}

/** Inverso de `sealBytes`. Lança `SecretError` com AAD, versão ou bytes diferentes. */
export function openBytes(bytes: Uint8Array, aad: string): Uint8Array {
  if (bytes[0] !== BYTES_VERSION) throw new SecretError('Versão do selo desconhecida');
  return new Uint8Array(openRaw(bytes.subarray(1), 'documents', aad));
}

/**
 * HMAC-SHA256 (hex) com a chave `lookup`: busca CPF e telefone por igualdade sem guardá-los em
 * claro. Normalize o valor antes (só dígitos, E.164) para o mesmo dado dar o mesmo hash.
 */
export function lookupHash(value: string): string {
  return createHmac('sha256', deriveKey('lookup')).update(value, 'utf8').digest('hex');
}
