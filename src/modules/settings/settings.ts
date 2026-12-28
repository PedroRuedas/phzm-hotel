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
