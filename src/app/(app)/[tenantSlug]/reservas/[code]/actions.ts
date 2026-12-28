'use server';

import type { ActionResult, ActionState } from '@/lib/action-result';
import { formatBRL } from '@/lib/money';
import { deleteDocument } from '@/modules/documents/documents';
import {
  cancelFnrhSubmission,
  excludeFnrhGuest,
  resubmitFnrh,
  submitFnrh,
} from '@/modules/fnrh/desk';
import { addCompanion, removeCompanion } from '@/modules/guests/companions';
import { saveFicha } from '@/modules/guests/ficha';
import {
  issuePrecheckinLink,
  type IssuedPrecheckinLink,
  type PrecheckinLink,
} from '@/modules/guests/precheckin';
import {
  deleteSensitive,
  revealSensitive,
  saveSensitive,
  type SensitiveView,
} from '@/modules/guests/sensitive';
import { setWhatsappOptIn } from '@/modules/guests/whatsapp-consent';
import {
  createPaymentLink,
  sendPaymentLinkMessage,
  type PaymentLink,
  type SentPaymentLink,
} from '@/modules/payments/payment-link';
import { addFolioItem, voidFolioItem } from '@/modules/reservations/charges';
import {
  approveRefund,
  refundCredit,
  refundOrphan,
  registerManualRefund,
  rejectRefund,
  retryRefund,
  type ManualRefundInput,
} from '@/modules/reservations/refunds';

import type { Guarded } from '../../_lib/member-action';
import { FormReader } from '../../_lib/settings-action';
import { readFolioItem, readVoidFolioItem, runChargeAction } from '../_lib/charge-action';
import { readReservationId, runDeskAction } from '../_lib/desk-action';
import {
  readAddCompanion,
  readFicha,
  readRemoveCompanion,
  readWhatsappOptIn,
  runFichaAction,
} from '../_lib/ficha-action';
import {
  readDeleteDocument,
  readSaveSensitive,
  readSensitiveTarget,
  runSensitiveAction,
} from '../_lib/sensitive-action';
import {
  readApproveRefund,
  readRefundCredit,
  readRejectRefund,
  runRefundAction,
} from '../_lib/refund-action';

export async function approveRefundAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runRefundAction(tenantSlug, (h) =>
    approveRefund(h, tenantSlug, readApproveRefund(form)),
  );
  if (!result.ok) return result;
  return {
    ok: true,
    at: result.at,
    message:
      result.value.method === 'PIX_MP'
        ? 'Reembolso aprovado. Acompanhe o estorno pelo Mercado Pago na ficha.'
        : `Reembolso aprovado. Estorno de ${formatBRL(result.value.amount)} registrado: lembre de devolver o valor ao hóspede.`,
  };
}

export async function rejectRefundAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runRefundAction(tenantSlug, (h) =>
    rejectRefund(h, tenantSlug, readRejectRefund(form)),
  );
  return result.ok
    ? { ok: true, at: result.at, message: 'Reembolso recusado. O motivo ficou registrado.' }
    : result;
}

export async function retryRefundAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runRefundAction(tenantSlug, (h) =>
    retryRefund(h, tenantSlug, { refundPaymentId: new FormReader(form).text('refundPaymentId') }),
  );
  return result.ok
    ? { ok: true, at: result.at, message: 'Acompanhe a nova tentativa de estorno na ficha.' }
    : result;
}

export async function registerManualRefundAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runRefundAction(tenantSlug, (h) => {
    const f = new FormReader(form);
    return registerManualRefund(h, tenantSlug, {
      refundPaymentId: f.text('refundPaymentId'),
      method: f.text('method') as ManualRefundInput['method'],
    });
  });
  return result.ok
    ? { ok: true, at: result.at, message: 'Devolução manual registrada na ficha.' }
    : result;
}

export async function refundOrphanAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runRefundAction(tenantSlug, (h) => {
    const f = new FormReader(form);
    const expectedAmount = f.int('expectedAmount', 'Confira o valor do Pix na ficha.');
    f.done();
    return refundOrphan(h, tenantSlug, { paymentId: f.text('paymentId'), expectedAmount });
  });
  return result.ok
    ? { ok: true, at: result.at, message: 'Acompanhe o estorno do Pix na ficha.' }
    : result;
}

export async function refundCreditAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runRefundAction(tenantSlug, (h) =>
    refundCredit(h, tenantSlug, readRefundCredit(form)),
  );
  return result.ok
    ? {
        ok: true,
        at: result.at,
        message:
          'Crédito devolvido. Se foi em dinheiro ou Pix manual, confira que o hóspede recebeu.',
      }
    : result;
}

export async function addFolioItemAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runChargeAction(tenantSlug, 'frontdesk.operate', (h) =>
    addFolioItem(h, tenantSlug, readFolioItem(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: 'Consumo lançado na conta.' } : result;
}

export async function voidFolioItemAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runChargeAction(tenantSlug, 'reservations.write', (h) =>
    voidFolioItem(h, tenantSlug, readVoidFolioItem(form)),
  );
  return result.ok
    ? { ok: true, at: result.at, message: 'Consumo estornado. O motivo ficou registrado.' }
    : result;
}

export async function createPaymentLinkAction(
  tenantSlug: string,
  _prev: Guarded<PaymentLink> | null,
  form: FormData,
): Promise<Guarded<PaymentLink>> {
  return runDeskAction(tenantSlug, 'reservas', (h) =>
    createPaymentLink(h, tenantSlug, readReservationId(form)),
  );
}

export async function saveFichaAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runFichaAction(tenantSlug, (h) => saveFicha(h, tenantSlug, readFicha(form)));
  if (!result.ok) return result;
  return {
    ok: true,
    at: result.at,
    message: result.value.fields.length > 0 ? 'Ficha do hóspede salva.' : 'Nada mudou na ficha.',
  };
}

/** Acompanhante novo com a ficha (`frontdesk.operate`), até o limite de hóspedes da reserva. */
export async function addCompanionAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runFichaAction(tenantSlug, (h) =>
    addCompanion(h, tenantSlug, readAddCompanion(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: 'Acompanhante adicionado.' } : result;
}

/** Tira o acompanhante da reserva (só antes de ir ao governo) e limpa os dados dele. */
export async function removeCompanionAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runFichaAction(tenantSlug, (h) =>
    removeCompanion(h, tenantSlug, readRemoveCompanion(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: 'Acompanhante removido.' } : result;
}

/**
 * A recepção grava que o hóspede autorizou avisos pelo WhatsApp (`optIn=true`) ou que pediu para
 * parar (`optIn=false`), `frontdesk.operate`.
 */
export async function setWhatsappOptInAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runFichaAction(tenantSlug, (h) =>
    setWhatsappOptIn(h, tenantSlug, readWhatsappOptIn(form)),
  );
  if (!result.ok) return result;
  const message =
    result.value.state === 'OPTED_IN'
      ? 'Avisos pelo WhatsApp autorizados.'
      : 'Mensagens pelo WhatsApp paradas para este hóspede.';
  return { ok: true, at: result.at, message };
}

/**
 * Mostra raça e deficiência do hóspede (`guests.view_documents`). Cada vez fica no registro
 * (`guest.sensitive_viewed`). Só lê: não revalida.
 */
export async function revealSensitiveAction(
  tenantSlug: string,
  _prev: Guarded<SensitiveView | null> | null,
  form: FormData,
): Promise<Guarded<SensitiveView | null>> {
  return runSensitiveAction(
    tenantSlug,
    (h) => revealSensitive(h, tenantSlug, readSensitiveTarget(form)),
    { revalidate: false },
  );
}

/** Grava raça e deficiência a pedido do hóspede (`frontdesk.operate` + `guests.view_documents`). */
export async function saveSensitiveAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runSensitiveAction(tenantSlug, (h) =>
    saveSensitive(h, tenantSlug, readSaveSensitive(form)),
  );
  if (!result.ok) return result;
  return {
    ok: true,
    at: result.at,
    message:
      result.value.fields.length > 0
        ? 'Dados opcionais salvos.'
        : 'Nada mudou nos dados opcionais.',
  };
}

/** Apaga raça e deficiência do hóspede. */
export async function deleteSensitiveAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runSensitiveAction(tenantSlug, (h) =>
    deleteSensitive(h, tenantSlug, readSensitiveTarget(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: 'Dados opcionais removidos.' } : result;
}

/**
 * Apaga a foto do documento (`guests.view_documents`). O registro fica (`guest.document_deleted`)
 * e o arquivo sai do storage no expurgo.
 */
export async function deleteDocumentAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runSensitiveAction(tenantSlug, (h) =>
    deleteDocument(h, tenantSlug, readDeleteDocument(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: 'Documento apagado.' } : result;
}

/** Link do pré-check-in (`frontdesk.operate`). Gerar de novo troca o link: o anterior para de valer. */
export async function issuePrecheckinLinkAction(
  tenantSlug: string,
  _prev: Guarded<PrecheckinLink> | null,
  form: FormData,
): Promise<Guarded<PrecheckinLink>> {
  return runFichaAction(tenantSlug, (h) =>
    issuePrecheckinLink(h, tenantSlug, readReservationId(form)),
  );
}

/**
 * "Enviar ao hóspede" no cartão do pré-check-in (`frontdesk.operate`, recusado com o hotel
 * suspenso): gera um link novo (o anterior para de valer) e põe na fila pelo WhatsApp autorizado
 * e pelo e-mail do hóspede.
 */
export async function sendPrecheckinMessageAction(
  tenantSlug: string,
  _prev: Guarded<IssuedPrecheckinLink> | null,
  form: FormData,
): Promise<Guarded<IssuedPrecheckinLink>> {
  return runFichaAction(tenantSlug, (h) =>
    issuePrecheckinLink(h, tenantSlug, { ...readReservationId(form), send: true }),
  );
}

/**
 * "Enviar ao hóspede" no cartão do link de pagamento (`frontdesk.operate`, recusado com o hotel
 * suspenso): o mesmo link de "Gerar link", na fila pelo WhatsApp autorizado e pelo e-mail.
 */
export async function sendPaymentLinkMessageAction(
  tenantSlug: string,
  _prev: Guarded<SentPaymentLink> | null,
  form: FormData,
): Promise<Guarded<SentPaymentLink>> {
  return runFichaAction(tenantSlug, (h) =>
    sendPaymentLinkMessage(h, tenantSlug, readReservationId(form)),
  );
}

/**
 * "Enviar ao governo" no cartão FNRH (`frontdesk.operate`, passa com o hotel suspenso): cria ou
 * reativa os envios da reserva. Quem envia é o job, em até um minuto.
 */
export async function submitFnrhAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runFichaAction(tenantSlug, (h) =>
    submitFnrh(h, tenantSlug, readReservationId(form)),
  );
  return result.ok ? { ok: true, at: result.at, message: 'Ficha na fila para o governo.' } : result;
}

/** "Reenviar" um envio com erro (`frontdesk.operate`): volta à fila com as tentativas zeradas. */
export async function resubmitFnrhAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runFichaAction(tenantSlug, (h) =>
    resubmitFnrh(h, tenantSlug, { submissionId: new FormReader(form).text('submissionId') }),
  );
  return result.ok
    ? { ok: true, at: result.at, message: 'Envio de novo na fila para o governo.' }
    : result;
}

/** "Não enviar" um envio à FNRH (`reservations.write`), com motivo. */
export async function cancelFnrhSubmissionAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runDeskAction(tenantSlug, 'reservas', (h) => {
    const f = new FormReader(form);
    return cancelFnrhSubmission(h, tenantSlug, {
      submissionId: f.text('submissionId'),
      reason: f.text('reason'),
    });
  });
  return result.ok ? { ok: true, at: result.at, message: 'Envio ao governo cancelado.' } : result;
}

/** "Não enviar este hóspede ao governo" (`reservations.write`), com motivo. */
export async function excludeFnrhGuestAction(
  tenantSlug: string,
  _prev: ActionState,
  form: FormData,
): Promise<ActionResult> {
  const result = await runDeskAction(tenantSlug, 'reservas', (h) => {
    const f = new FormReader(form);
    return excludeFnrhGuest(h, tenantSlug, {
      reservationId: f.text('reservationId'),
      guestId: f.text('guestId'),
      reason: f.text('reason'),
    });
  });
  return result.ok
    ? { ok: true, at: result.at, message: 'Hóspede fora do envio ao governo.' }
    : result;
}
