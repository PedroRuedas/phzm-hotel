/**
 * Autorização de avisos pelo WhatsApp (spec 5B §5.5.2). O hóspede autoriza no site
 * (`CHECKOUT`), no balcão (`DESK`) ou no pré-check-in (`PRECHECKIN`); a saída pela ficha grava
 * `whatsappOptOutAt` daquele hóspede. Quem envia (`enqueueGuestMessage`, `messages.send`) usa
 * `whatsappOptInState`: só `OPTED_IN` recebe. O "PARAR" pelo próprio WhatsApp é outra coisa, a
 * supressão global do número (`whatsapp_suppression`), e não passa por aqui.
 *
 * Nada aqui audita: quem chama sabe o ator e audita `guest.whatsapp_opt_in` /
 * `guest.whatsapp_opt_out`, só com ids e a origem, nunca o telefone.
 */
import { normalizeWaId } from '@/modules/whatsapp/phone';
import type { TenantTx } from '@/server/db/tenant';
import { lookupHash, SecretError } from '@/server/security/secrets';

/** Versão do texto da autorização (sobe quando o texto muda). */
export const WHATSAPP_CONSENT_VERSION = '2026-12-22';

export type WhatsappOptInSource = 'CHECKOUT' | 'DESK' | 'PRECHECKIN';

export type WhatsappOptInState = 'OPTED_IN' | 'OPTED_OUT' | 'NONE';

/**
 * Hash de busca do telefone (`Guest.phoneLookup`, `MessageLog.toLookup`, supressão): o
 * `lookupHash` do número na forma do WhatsApp (`normalizeWaId`). Sem telefone, ou com um que
 * não vira número de WhatsApp, `null`.
 *
 * Sem `PAYMENTS_ENCRYPTION_KEY` (hotel sem Mercado Pago, WhatsApp, FNRH nem documentos: o
 * `env.ts` só a exige com eles) também `null`, em vez de derrubar a reserva: sem a chave não há
 * WhatsApp para casar, e o `guests.retention` preenche o hash quando a chave chegar.
 */
export function phoneLookupOf(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const waId = normalizeWaId(phone);
  if (!waId) return null;
  try {
    return lookupHash(waId);
  } catch (error) {
    if (error instanceof SecretError) return null;
    throw error;
  }
}

/**
 * Grava a autorização do hóspede: instante, versão e origem, e apaga uma saída anterior. Só em
 * hóspede não anonimizado (o anonimizado fica como está).
 */
export async function recordWhatsappOptIn(
  tx: TenantTx,
  tenantId: string,
  guestId: string,
  source: WhatsappOptInSource,
  now: Date,
): Promise<void> {
  await tx.guest.updateMany({
    where: { tenantId, id: guestId, anonymizedAt: null },
    data: {
      whatsappOptInAt: now,
      whatsappOptInVersion: WHATSAPP_CONSENT_VERSION,
      whatsappOptInSource: source,
      whatsappOptOutAt: null,
    },
  });
}

/** Grava a saída ("Parar mensagens pelo WhatsApp"). A autorização antiga fica como registro. */
export async function recordWhatsappOptOut(
  tx: TenantTx,
  tenantId: string,
  guestId: string,
  now: Date,
): Promise<void> {
  await tx.guest.updateMany({
    where: { tenantId, id: guestId, anonymizedAt: null },
    data: { whatsappOptOutAt: now },
  });
}

/** Autorizado só quando a autorização é posterior a qualquer saída. */
export function whatsappOptInState(g: {
  whatsappOptInAt: Date | null;
  whatsappOptOutAt: Date | null;
}): WhatsappOptInState {
  if (g.whatsappOptInAt && (!g.whatsappOptOutAt || g.whatsappOptInAt > g.whatsappOptOutAt)) {
    return 'OPTED_IN';
  }
  return g.whatsappOptOutAt ? 'OPTED_OUT' : 'NONE';
}
