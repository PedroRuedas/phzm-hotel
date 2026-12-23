/**
 * Fotos de documento do hóspede no painel (Fase 5B §5.1.2–§5.1.5).
 *
 * - Enviar (`uploadDeskDocument`): `frontdesk.operate`, com o hotel suspenso também. Quatro
 *   passos, sem HTTP externo dentro de transação: tipo pelos bytes (fora de transação) →
 *   transação curta com as checagens → cifra (`sealBytes`, AAD `<tenantId>:<documentId>`) e
 *   `storage.put` fora de transação → transação com `lockReservation` que repete as checagens e
 *   grava a linha. Se o `put` falha, nada é gravado nem auditado.
 * - Ver (`readDeskDocument`): `guests.view_documents`; o audit `guest.document_viewed` é gravado
 *   (e a transação fechada) antes de ler o objeto.
 * - Apagar (`deleteDocument`): `guests.view_documents`; marca `deletedAt` com `MANUAL`. O objeto
 *   sai depois, no expurgo.
 * - Os audits levam só ids, o tipo, o mime e o tamanho. Nunca a chave do objeto nem o conteúdo.
 */
import { createHash, randomUUID } from 'node:crypto';

import { z } from 'zod';

import { GuestDocumentKind } from '@/generated/prisma/enums';
import { recordAudit } from '@/modules/audit/audit';
import { reservationGuests } from '@/modules/guests/reservation-guests';
import { lockReservation } from '@/modules/reservations/shared';
import { NotFoundError } from '@/server/auth/errors';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';
import { openBytes, sealBytes } from '@/server/security/secrets';
import { getStorage } from '@/server/storage/get-storage';
import { objectKey } from '@/server/storage/object-key';
import { type ObjectStorage, StorageError } from '@/server/storage/storage';

import { ACCEPTED_MIMES, type AcceptedMime, detectFileType } from './file-type';

export const DOCUMENTS_CONSENT_VERSION = '2026-12-22';
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ACTIVE_PER_GUEST = 6;
/** Pré-check-in: teto de documentos ativos por hóspede do formulário (slot). */
export const MAX_ACTIVE_PER_SLOT = 3;
/** Pré-check-in: teto da soma dos documentos ativos (60 MB). */
export const MAX_PRECHECKIN_BYTES = 60 * 1024 * 1024;

export const GUEST_DOCUMENT_KINDS = Object.values(GuestDocumentKind) as [
  GuestDocumentKind,
  ...GuestDocumentKind[],
];

export type DocumentErrorCode =
  | 'TYPE'
  | 'TOO_LARGE'
  | 'LIMIT'
  | 'CONSENT'
  | 'NOT_FOUND'
  | 'ANONYMIZED'
  | 'STORAGE'
  | 'NOT_CONFIGURED'
  | 'COMPANION_CONSENT'
  | 'SLOT'
  | 'SLOT_LIMIT'
  | 'PRECHECKIN_TOTAL'
  | 'OFF';

export const DOCUMENT_ERRORS: Record<DocumentErrorCode, { status: number; message: string }> = {
  TOO_LARGE: { status: 413, message: 'Arquivo grande demais. O limite é 10 MB.' },
  TYPE: { status: 415, message: 'Envie uma foto (JPG, PNG ou WebP) ou um PDF.' },
  LIMIT: {
    status: 409,
    message: `Este hóspede já tem ${MAX_ACTIVE_PER_GUEST} documentos. Apague um para enviar outro.`,
  },
  CONSENT: {
    status: 400,
    message: 'Confirme que o hóspede autorizou guardar a foto do documento.',
  },
  NOT_FOUND: { status: 404, message: 'Documento não encontrado.' },
  ANONYMIZED: {
    status: 409,
    message: 'Os dados deste hóspede foram anonimizados e não recebem documentos.',
  },
  STORAGE: {
    status: 503,
    message: 'Não deu para guardar o arquivo agora. Tente de novo em instantes.',
  },
  NOT_CONFIGURED: { status: 503, message: 'Documentos não disponíveis neste servidor.' },
  // Só no pré-check-in (link do hóspede).
  COMPANION_CONSENT: {
    status: 400,
    message: 'Confirme que este acompanhante autorizou o envio da foto do documento.',
  },
  SLOT: {
    status: 400,
    message: 'A reserva não tem lugar para mais este hóspede. Fale com a recepção.',
  },
  SLOT_LIMIT: {
    status: 409,
    message: `Este hóspede já tem ${MAX_ACTIVE_PER_SLOT} fotos. Troque uma das que já enviou.`,
  },
  PRECHECKIN_TOTAL: {
    status: 409,
    message: 'As fotos desta ficha passaram do limite de 60 MB. Envie fotos menores.',
  },
  OFF: { status: 403, message: 'Este hotel não recebe fotos de documento pelo link.' },
};

/** Recusa do fluxo de documentos, com o status HTTP e o texto para a tela. */
export class DocumentError extends Error {
  readonly code: DocumentErrorCode;
  readonly status: number;
  /** Para o alerta do storage fora do ar (só o id do hotel, nunca a chave). */
  readonly tenantId: string | null;

  constructor(code: DocumentErrorCode, opts: { cause?: unknown; tenantId?: string } = {}) {
    super(DOCUMENT_ERRORS[code].message, { cause: opts.cause });
    this.name = 'DocumentError';
    this.code = code;
    this.status = DOCUMENT_ERRORS[code].status;
    this.tenantId = opts.tenantId ?? null;
  }
}

export interface DocumentMeta {
  id: string;
  kind: GuestDocumentKind;
  mime: AcceptedMime;
  sizeBytes: number;
  createdAt: Date;
  /** `'guest'` quando o próprio hóspede enviou; senão, o nome de quem enviou. */
  uploadedBy: 'guest' | string;
}

export interface DocumentDeps {
  /** `undefined` usa `getStorage()`; `null` = storage não configurado. */
  storage?: ObjectStorage | null;
  now?: () => Date;
}

const CODE = /^[A-Z0-9]{6}$/;

export function storageOf(deps: DocumentDeps): ObjectStorage {
  const storage = deps.storage === undefined ? getStorage() : deps.storage;
  if (!storage) throw new DocumentError('NOT_CONFIGURED');
  return storage;
}

function canonicalCode(raw: string): string {
  const code = raw.trim().toUpperCase();
  if (!CODE.test(code)) throw new DocumentError('NOT_FOUND');
  return code;
}

function isAcceptedMime(value: string): value is AcceptedMime {
  return (ACCEPTED_MIMES as readonly string[]).includes(value);
}

/** `image/jpeg; charset=x` → `image/jpeg`. */
function baseMime(contentType: string): string {
  return contentType.split(';')[0]!.trim().toLowerCase();
}

/**
 * Passo 1 do upload (painel e pré-check-in), fora de transação: até `MAX_DOCUMENT_BYTES` e o
 * tipo pelos primeiros bytes, que precisa bater com o `Content-Type` declarado.
 */
export function checkFile(bytes: Uint8Array, contentType: string): AcceptedMime {
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new DocumentError('TOO_LARGE');
  const mime = detectFileType(bytes);
  const declared = baseMime(contentType);
  if (!mime || !isAcceptedMime(declared) || declared !== mime) throw new DocumentError('TYPE');
  return mime;
}

async function reservationIdByCode(tx: TenantTx, tenantId: string, code: string): Promise<string> {
  const r = await tx.reservation.findFirst({ where: { tenantId, code }, select: { id: true } });
  if (!r) throw new DocumentError('NOT_FOUND');
  return r.id;
}

/**
 * O hóspede é da reserva, não está anonimizado e tem menos de `MAX_ACTIVE_PER_GUEST`
 * documentos ativos. Usado antes do `put` e de novo sob `lockReservation`.
 */
async function checkUpload(
  tx: TenantTx,
  tenantId: string,
  reservationId: string,
  guestId: string,
): Promise<void> {
  const rows = await reservationGuests(tx, tenantId, reservationId);
  if (!rows.some((row) => row.guestId === guestId)) throw new DocumentError('NOT_FOUND');
  const guest = await tx.guest.findFirst({
    where: { tenantId, id: guestId },
    select: { anonymizedAt: true },
  });
  if (!guest) throw new DocumentError('NOT_FOUND');
  if (guest.anonymizedAt) throw new DocumentError('ANONYMIZED');
  const active = await tx.guestDocument.count({
    where: { tenantId, guestId, deletedAt: null },
  });
  if (active >= MAX_ACTIVE_PER_GUEST) throw new DocumentError('LIMIT');
}

const uploadInput = z.object({
  guestId: z.uuid(),
  kind: z.enum(GUEST_DOCUMENT_KINDS),
});

export interface UploadDeskDocumentInput {
  headers: Headers;
  tenantSlug: string;
  code: string;
  guestId: string;
  kind: GuestDocumentKind;
  consent: true;
  contentType: string;
  bytes: Uint8Array;
}

/** A recepção anexa a foto do documento de um hóspede da reserva `code`. */
export async function uploadDeskDocument(
  input: UploadDeskDocumentInput,
  deps: DocumentDeps = {},
): Promise<{ documentId: string }> {
  const { userId, tenantId } = await requireMembership(
    input.headers,
    input.tenantSlug,
    'frontdesk.operate',
    { allowWhenSuspended: true },
  );
  const storage = storageOf(deps);
  if (input.consent !== true) throw new DocumentError('CONSENT');
  const parsed = uploadInput.safeParse({ guestId: input.guestId, kind: input.kind });
  if (!parsed.success) throw new DocumentError('NOT_FOUND');
  const { guestId, kind } = parsed.data;
  const code = canonicalCode(input.code);

  // 1. Fora de transação: tamanho e tipo pelos primeiros bytes.
  const { bytes } = input;
  const mime = checkFile(bytes, input.contentType);

  // 2. Transação curta: hóspede da reserva, não anonimizado, abaixo do limite.
  const reservationId = await withTenant(tenantId, async (tx) => {
    const id = await reservationIdByCode(tx, tenantId, code);
    await checkUpload(tx, tenantId, id, guestId);
    return id;
  });

  // 3. Fora de transação: cifra e guarda. Se falhar, nada é gravado.
  const documentId = randomUUID();
  const key = objectKey(tenantId, documentId);
  const sealed = sealBytes(bytes, `${tenantId}:${documentId}`);
  try {
    await storage.put(key, sealed);
  } catch (error) {
    throw new DocumentError('STORAGE', { cause: error, tenantId });
  }

  // 4. Com a trava da reserva (a mesma da ficha e da anonimização): repete as checagens e
  //    grava. Se recusar, o objeto fica sem linha; tenta apagar já (o expurgo cobre o resto).
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try {
    await withTenant(tenantId, async (tx) => {
      await lockReservation(tx, tenantId, reservationId);
      await checkUpload(tx, tenantId, reservationId, guestId);
      await tx.guestDocument.create({
        data: {
          id: documentId,
          tenantId,
          guestId,
          reservationId,
          kind,
          storageKey: key,
          mime,
          sizeBytes: bytes.byteLength,
          sha256,
          consentVersion: DOCUMENTS_CONSENT_VERSION,
          uploadedByUserId: userId,
          createdAt: (deps.now ?? (() => new Date()))(),
        },
      });
      await recordAudit(tx, {
        actorUserId: userId,
        action: 'guest.document_uploaded',
        entity: 'guest_document',
        entityId: documentId,
        metadata: { documentId, guestId, kind, mime, sizeBytes: bytes.byteLength },
      });
    });
  } catch (error) {
    await storage.delete(key).catch(() => undefined);
    throw error;
  }
  return { documentId };
}

export interface ReadDeskDocumentInput {
  headers: Headers;
  tenantSlug: string;
  code: string;
  documentId: string;
}

/**
 * Bytes em claro de um documento ativo da reserva `code`. O acesso fica registrado
 * (`guest.document_viewed`) antes de o objeto ser lido, mesmo que a leitura falhe.
 */
export async function readDeskDocument(
  input: ReadDeskDocumentInput,
  deps: DocumentDeps = {},
): Promise<{ mime: AcceptedMime; bytes: Uint8Array }> {
  const { userId, tenantId } = await requireMembership(
    input.headers,
    input.tenantSlug,
    'guests.view_documents',
    { allowWhenSuspended: true },
  );
  const storage = storageOf(deps);
  const documentId = z.uuid().safeParse(input.documentId);
  if (!documentId.success) throw new DocumentError('NOT_FOUND');
  const code = canonicalCode(input.code);

  const doc = await withTenant(tenantId, async (tx) => {
    const reservationId = await reservationIdByCode(tx, tenantId, code);
    const row = await tx.guestDocument.findFirst({
      where: {
        tenantId,
        id: documentId.data,
        reservationId,
        deletedAt: null,
        storageKey: { not: null },
      },
      select: { id: true, guestId: true, kind: true, mime: true, storageKey: true },
    });
    if (!row?.storageKey || !isAcceptedMime(row.mime)) throw new DocumentError('NOT_FOUND');
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'guest.document_viewed',
      entity: 'guest_document',
      entityId: row.id,
      metadata: { documentId: row.id, guestId: row.guestId, kind: row.kind },
    });
    return { ...row, storageKey: row.storageKey, mime: row.mime };
  });

  let sealed: Uint8Array | null;
  try {
    sealed = await storage.get(doc.storageKey);
  } catch (error) {
    if (error instanceof StorageError && error.code === 'NOT_FOUND') {
      throw new DocumentError('NOT_FOUND');
    }
    throw new DocumentError('STORAGE', { cause: error, tenantId });
  }
  if (!sealed) throw new DocumentError('NOT_FOUND');
  return { mime: doc.mime, bytes: openBytes(sealed, `${tenantId}:${doc.id}`) };
}

const deleteInput = z.object({ reservationId: z.uuid(), documentId: z.uuid() });

export interface DeleteDocumentInput {
  reservationId: string;
  documentId: string;
}

/** Apaga (marca `deletedAt`, motivo `MANUAL`) um documento ativo da reserva. */
export async function deleteDocument(
  headers: Headers,
  tenantSlug: string,
  rawInput: DeleteDocumentInput,
  now: Date = new Date(),
): Promise<void> {
  const { userId, tenantId } = await requireMembership(
    headers,
    tenantSlug,
    'guests.view_documents',
    { allowWhenSuspended: true },
  );
  const parsed = deleteInput.safeParse({
    reservationId: rawInput.reservationId,
    documentId: rawInput.documentId,
  });
  if (!parsed.success) throw new NotFoundError();
  const { reservationId, documentId } = parsed.data;
  await withTenant(tenantId, async (tx) => {
    await lockReservation(tx, tenantId, reservationId);
    const row = await tx.guestDocument.findFirst({
      where: { tenantId, id: documentId, reservationId, deletedAt: null },
      select: { guestId: true, kind: true },
    });
    if (!row) throw new NotFoundError();
    await tx.guestDocument.update({
      where: { id: documentId },
      data: { deletedAt: now, deleteReason: 'MANUAL' },
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'guest.document_deleted',
      entity: 'guest_document',
      entityId: documentId,
      metadata: { documentId, guestId: row.guestId, kind: row.kind },
    });
  });
}

/**
 * Para a ficha da reserva: os documentos ativos de cada hóspede (só para quem tem
 * `guests.view_documents`) e se o servidor tem storage. Só metadados, sem auditoria.
 */
export async function loadDeskDocuments(
  headers: Headers,
  tenantSlug: string,
  reservationId: string,
): Promise<{ configured: boolean; byGuest: Map<string, DocumentMeta[]> }> {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'guests.view_documents', {
    allowWhenSuspended: true,
  });
  const parsed = z.uuid().safeParse(reservationId);
  if (!parsed.success) throw new NotFoundError();
  const byGuest = await withTenant(tenantId, async (tx) => {
    const rows = await reservationGuests(tx, tenantId, parsed.data);
    return listGuestDocuments(
      tx,
      tenantId,
      rows.map((row) => row.guestId),
    );
  });
  return { configured: getStorage() !== null, byGuest };
}

/** Documentos ativos de cada hóspede (só metadados: nada é lido do storage nem auditado). */
export async function listGuestDocuments(
  tx: TenantTx,
  tenantId: string,
  guestIds: string[],
): Promise<Map<string, DocumentMeta[]>> {
  const result = new Map<string, DocumentMeta[]>(guestIds.map((id) => [id, []]));
  if (guestIds.length === 0) return result;
  const rows = await tx.guestDocument.findMany({
    where: { tenantId, guestId: { in: guestIds }, deletedAt: null },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      guestId: true,
      kind: true,
      mime: true,
      sizeBytes: true,
      createdAt: true,
      uploadedByUserId: true,
    },
  });
  const userIds = [
    ...new Set(rows.flatMap((r) => (r.uploadedByUserId ? [r.uploadedByUserId] : []))),
  ];
  // Tabelas do Better Auth (sem RLS): o filtro pela organização é obrigatório.
  const members = userIds.length
    ? await tx.member.findMany({
        where: { organizationId: tenantId, userId: { in: userIds } },
        select: { userId: true, user: { select: { name: true } } },
      })
    : [];
  const names = new Map(members.map((m) => [m.userId, m.user.name]));
  for (const row of rows) {
    if (!row.guestId || !isAcceptedMime(row.mime)) continue;
    result.get(row.guestId)?.push({
      id: row.id,
      kind: row.kind,
      mime: row.mime,
      sizeBytes: row.sizeBytes,
      createdAt: row.createdAt,
      uploadedBy: row.uploadedByUserId
        ? (names.get(row.uploadedByUserId) ?? 'Alguém da equipe')
        : 'guest',
    });
  }
  return result;
}
