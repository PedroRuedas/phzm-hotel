/**
 * Configurações do hotel: política de sinal, prazos, Pix manual e página pública de reservas.
 * Uma linha por hotel, criada só na primeira gravação; sem linha valem os padrões.
 */
import { z } from 'zod';

import { definedOnly } from '@/lib/patch';
import { recordAudit } from '@/modules/audit/audit';
import { requireMembership } from '@/server/auth/session';
import { withTenant, type TenantTx } from '@/server/db/tenant';

export const DEPOSIT_TYPES = ['PCT', 'FIXED', 'FULL'] as const;
export const PIX_KEY_TYPES = ['CPF', 'CNPJ', 'EMAIL', 'PHONE', 'RANDOM'] as const;

export interface SettingsView {
  depositType: (typeof DEPOSIT_TYPES)[number];
  depositValue: number;
  siteHoldMinutes: number;
  deskHoldHours: number;
  noShowCutoffTime: string;
  pixKey: string | null;
  pixKeyType: (typeof PIX_KEY_TYPES)[number] | null;
  pixHolderName: string | null;
  whatsappContact: string | null;
  addressLine: string | null;
  publicDescription: string | null;
  publicBookingEnabled: boolean;
}

export const SETTINGS_DEFAULTS: SettingsView = {
  depositType: 'PCT',
  depositValue: 30,
  siteHoldMinutes: 30,
  deskHoldHours: 24,
  noShowCutoffTime: '18:00',
  pixKey: null,
  pixKeyType: null,
  pixHolderName: null,
  whatsappContact: null,
  addressLine: null,
  publicDescription: null,
  publicBookingEnabled: false,
};

const optionalText = (max: number) => z.string().trim().min(1).max(max).nullable();

// Campos SEM default: o patch de update é `.partial()` deles (no Zod 4, um default dentro
// do `.partial()` ainda é aplicado e sobrescreveria o valor gravado).
const settingsFields = z.object({
  depositType: z.enum(DEPOSIT_TYPES),
  depositValue: z.number().int().min(0).max(100_000_000),
  siteHoldMinutes: z.number().int().min(10).max(120),
  deskHoldHours: z.number().int().min(1).max(168),
  noShowCutoffTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use o formato HH:MM.'),
  pixKey: optionalText(140),
  pixKeyType: z.enum(PIX_KEY_TYPES).nullable(),
  pixHolderName: optionalText(80),
  whatsappContact: z
    .string()
    .regex(/^\+[1-9]\d{7,14}$/, 'Use o formato internacional, como +5511999990000.')
    .nullable(),
  addressLine: optionalText(200),
  publicDescription: optionalText(2000),
  publicBookingEnabled: z.boolean(),
});

const settingsPatch = settingsFields.partial();

/** Regras entre campos: conferem o resultado da mesclagem (gravado + patch), não o patch solto. */
const depositRule = settingsFields.superRefine((s, ctx) => {
  if (s.depositType === 'PCT' && s.depositValue > 100) {
    ctx.addIssue({
      code: 'custom',
      path: ['depositValue'],
      message: 'O percentual do sinal vai de 0 a 100.',
    });
  }
});

/**
 * Chave sem tipo (ou tipo sem chave) não serve para o hóspede pagar: os dois andam juntos.
 * Só vale quando o patch mexe na chave ou no tipo: uma linha antiga com chave e sem tipo
 * ainda grava os outros campos (a página pública já a trata como sem Pix).
 */
const pixRule = settingsFields.superRefine((s, ctx) => {
  if (s.pixKey !== null && s.pixKeyType === null) {
    ctx.addIssue({ code: 'custom', path: ['pixKeyType'], message: 'Escolha o tipo da chave Pix.' });
  }
  if (s.pixKey === null && s.pixKeyType !== null) {
    ctx.addIssue({ code: 'custom', path: ['pixKey'], message: 'Informe a chave Pix.' });
  }
});

export type SettingsPatch = z.input<typeof settingsPatch>;

/** Copia só os campos de `SettingsView` (a linha do banco traz também `tenantId` e `updatedAt`). */
function toView(row: SettingsView): SettingsView {
  return {
    depositType: row.depositType,
    depositValue: row.depositValue,
    siteHoldMinutes: row.siteHoldMinutes,
    deskHoldHours: row.deskHoldHours,
    noShowCutoffTime: row.noShowCutoffTime,
    pixKey: row.pixKey,
    pixKeyType: row.pixKeyType,
    pixHolderName: row.pixHolderName,
    whatsappContact: row.whatsappContact,
    addressLine: row.addressLine,
    publicDescription: row.publicDescription,
    publicBookingEnabled: row.publicBookingEnabled,
  };
}

/** Configurações do hotel dentro de uma transação de tenant; sem linha, os padrões. */
export async function getSettings(tx: TenantTx, tenantId: string): Promise<SettingsView> {
  const row = await tx.tenantSettings.findFirst({ where: { tenantId } });
  return row ? toView(row) : { ...SETTINGS_DEFAULTS };
}

/** Configurações para a tela do dono/gerente. Exige `settings.manage`. */
export async function getTenantSettings(
  headers: Headers,
  tenantSlug: string,
): Promise<SettingsView> {
  // Leitura: o painel suspenso fica só para consulta (D4).
  const { tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, (tx) => getSettings(tx, tenantId));
}

/**
 * Grava só as chaves presentes no patch cujo valor muda (`null` limpa um campo opcional).
 * O audit lista as chaves alteradas, nunca os valores (a chave Pix não pode ir para o log);
 * sem mudança, nada é gravado. Com o sinal em pagamento total, o `depositValue` gravado
 * fica como está: voltar para percentual ou valor fixo recupera o número anterior.
 */
export async function updateTenantSettings(
  headers: Headers,
  tenantSlug: string,
  rawPatch: SettingsPatch,
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const parsed = definedOnly(settingsPatch.parse(rawPatch));
  await withTenant(tenantId, async (tx) => {
    const current = await getSettings(tx, tenantId);
    const { depositValue, ...rest } = parsed;
    const full = (parsed.depositType ?? current.depositType) === 'FULL';
    const candidate: SettingsPatch = full || depositValue === undefined ? rest : parsed;
    const patch = Object.fromEntries(
      Object.entries(candidate).filter(
        ([key, value]) => current[key as keyof SettingsView] !== value,
      ),
    ) as SettingsPatch;
    const merged = { ...current, ...patch };
    depositRule.parse(merged);
    if ('pixKey' in parsed || 'pixKeyType' in parsed) pixRule.parse(merged);
    if (Object.keys(patch).length === 0) return;
    await tx.tenantSettings.upsert({
      where: { tenantId },
      create: { tenantId, ...patch },
      update: patch,
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'settings.updated',
      entity: 'tenant_settings',
      entityId: tenantId,
      metadata: { fields: Object.keys(patch) },
    });
  });
}

/** Documentos no pré-check-in (Fase 5B §5.1.7). */
export const PRECHECKIN_DOCUMENTS_MODES = ['OFF', 'OPTIONAL', 'REQUIRED'] as const;
export type PrecheckinDocumentsSetting = (typeof PRECHECKIN_DOCUMENTS_MODES)[number];

/** Privacidade (Fase 5B §5.1.6, §5.6): prazo das fotos de documento e documentos no pré-check-in. */
export interface PrivacySettingsView {
  /** Dias depois da saída até as fotos serem apagadas (0 = no dia seguinte). */
  documentRetentionDays: number;
  precheckinDocuments: PrecheckinDocumentsSetting;
}

export const PRIVACY_DEFAULTS: PrivacySettingsView = {
  documentRetentionDays: 90,
  precheckinDocuments: 'OPTIONAL',
};

export const MAX_DOCUMENT_RETENTION_DAYS = 1825;

const privacyPatch = z
  .object({
    documentRetentionDays: z.number().int().min(0).max(MAX_DOCUMENT_RETENTION_DAYS),
    precheckinDocuments: z.enum(PRECHECKIN_DOCUMENTS_MODES),
  })
  .partial();

export type PrivacySettingsPatch = z.input<typeof privacyPatch>;

/** Privacidade do hotel dentro de uma transação de tenant; sem linha, os padrões. */
export async function getPrivacySettings(
  tx: TenantTx,
  tenantId: string,
): Promise<PrivacySettingsView> {
  const row = await tx.tenantSettings.findFirst({
    where: { tenantId },
    select: { documentRetentionDays: true, precheckinDocuments: true },
  });
  return row ? { ...row } : { ...PRIVACY_DEFAULTS };
}

/** Privacidade para a tela de configurações. Exige `settings.manage`. */
export async function getTenantPrivacySettings(
  headers: Headers,
  tenantSlug: string,
): Promise<PrivacySettingsView> {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, (tx) => getPrivacySettings(tx, tenantId));
}

/**
 * Grava só as chaves presentes no patch cujo valor muda. Audita `settings.updated` com os nomes
 * dos campos alterados; sem mudança, nada é gravado.
 */
export async function updatePrivacySettings(
  headers: Headers,
  tenantSlug: string,
  rawPatch: PrivacySettingsPatch,
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const parsed = definedOnly(privacyPatch.parse(rawPatch));
  await withTenant(tenantId, async (tx) => {
    const current = await getPrivacySettings(tx, tenantId);
    const patch = Object.fromEntries(
      Object.entries(parsed).filter(
        ([key, value]) => current[key as keyof PrivacySettingsView] !== value,
      ),
    ) as PrivacySettingsPatch;
    if (Object.keys(patch).length === 0) return;
    await tx.tenantSettings.upsert({
      where: { tenantId },
      create: { tenantId, ...patch },
      update: patch,
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'settings.updated',
      entity: 'tenant_settings',
      entityId: tenantId,
      metadata: { fields: Object.keys(patch) },
    });
  });
}

/** Mensagens (Fase 5B §5.5.3, §5.5.7, §5.5.8): lembrete de chegada e avaliação pós-estadia. */
export interface MessageSettingsView {
  reminderEnabled: boolean;
  /** Dias antes da entrada em que o lembrete sai (1 a 7). */
  reminderDaysBefore: number;
  /** Vai na variável `instrucoes` do lembrete; vazio vira "Até breve!" no template. */
  arrivalInstructions: string | null;
  reviewEnabled: boolean;
  /** Para onde `/avaliar/<hotel>` leva o hóspede (Google, TripAdvisor...). */
  reviewUrl: string | null;
}

export const MESSAGE_SETTINGS_DEFAULTS: MessageSettingsView = {
  reminderEnabled: true,
  reminderDaysBefore: 2,
  arrivalInstructions: null,
  reviewEnabled: false,
  reviewUrl: null,
};

export const MAX_ARRIVAL_INSTRUCTIONS = 300;
export const MAX_REVIEW_URL = 500;

/** A Meta recusa quebra de linha numa variável de template (§5.5.3). */
const NO_LINE_BREAK = /^[^\r\n]*$/;

const messagePatch = z
  .object({
    reminderEnabled: z.boolean(),
    reminderDaysBefore: z.number().int().min(1).max(7),
    arrivalInstructions: z
      .string()
      .regex(NO_LINE_BREAK)
      .trim()
      .max(MAX_ARRIVAL_INSTRUCTIONS)
      .transform((v) => v || null)
      .nullable(),
    reviewEnabled: z.boolean(),
    reviewUrl: z
      .url({ protocol: /^https$/ })
      .max(MAX_REVIEW_URL)
      .nullable(),
  })
  .partial();

/** Avaliação ligada precisa do link: confere o resultado da mesclagem (gravado + patch). */
const reviewRule = z
  .object({ reviewEnabled: z.boolean(), reviewUrl: z.string().nullable() })
  .superRefine((s, ctx) => {
    if (s.reviewEnabled && !s.reviewUrl) {
      ctx.addIssue({
        code: 'custom',
        path: ['reviewUrl'],
        message: 'Para ligar a avaliação, informe o link começando com https://.',
      });
    }
  });

export type MessageSettingsPatch = z.input<typeof messagePatch>;

/** Mensagens do hotel dentro de uma transação de tenant; sem linha, os padrões. */
export async function getMessageSettings(
  tx: TenantTx,
  tenantId: string,
): Promise<MessageSettingsView> {
  const row = await tx.tenantSettings.findFirst({
    where: { tenantId },
    select: {
      reminderEnabled: true,
      reminderDaysBefore: true,
      arrivalInstructions: true,
      reviewEnabled: true,
      reviewUrl: true,
    },
  });
  return row ? { ...row } : { ...MESSAGE_SETTINGS_DEFAULTS };
}

/**
 * A tela Configurações → Mensagens: as configurações e o horário de entrada (para a prévia).
 * Exige `settings.manage`; o painel suspenso fica só para consulta.
 */
export async function getMessageSettingsScreen(
  headers: Headers,
  tenantSlug: string,
): Promise<{ settings: MessageSettingsView; checkInTime: string }> {
  const { tenantId } = await requireMembership(headers, tenantSlug, 'settings.manage', {
    allowWhenSuspended: true,
  });
  return withTenant(tenantId, async (tx) => {
    const settings = await getMessageSettings(tx, tenantId);
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { checkInTime: true },
    });
    return { settings, checkInTime: tenant.checkInTime };
  });
}

/**
 * Grava só as chaves presentes no patch cujo valor muda. Audita `settings.updated` com os nomes
 * dos campos alterados (nunca o texto nem o link); sem mudança, nada é gravado.
 */
export async function updateMessageSettings(
  headers: Headers,
  tenantSlug: string,
  rawPatch: MessageSettingsPatch,
): Promise<void> {
  const { tenantId, userId } = await requireMembership(headers, tenantSlug, 'settings.manage');
  const parsed = definedOnly(messagePatch.parse(rawPatch));
  await withTenant(tenantId, async (tx) => {
    const current = await getMessageSettings(tx, tenantId);
    const patch = Object.fromEntries(
      Object.entries(parsed).filter(
        ([key, value]) => current[key as keyof MessageSettingsView] !== value,
      ),
    ) as Partial<MessageSettingsView>;
    reviewRule.parse({ ...current, ...patch });
    if (Object.keys(patch).length === 0) return;
    await tx.tenantSettings.upsert({
      where: { tenantId },
      create: { tenantId, ...patch },
      update: patch,
    });
    await recordAudit(tx, {
      actorUserId: userId,
      action: 'settings.updated',
      entity: 'tenant_settings',
      entityId: tenantId,
      metadata: { fields: Object.keys(patch) },
    });
  });
}
