/**
 * Alertas de cobrança que o admin vê em /admin/assinaturas ("Alertas de cobrança"), com o rótulo
 * em português. Cada ação aqui conta na `platform_subscription_overview_v2()` e é lida pela policy
 * `owner_subscription_alerts` (migração 20261223140000, que as duas recriam com esta mesma lista):
 * uma ação nova precisa entrar nos três lugares, e o teste de schema confere.
 * Só contam linhas com `metadata.alert = true`.
 */
export const SUBSCRIPTION_ALERT_LABEL = {
  // 6A (Pix)
  'subscription.late_payment': 'Pix pago após o encerramento',
  'subscription.amount_mismatch': 'Divergência de valor',
  'subscription.reference_mismatch': 'Divergência de referência',
  // 6B (cartão)
  'subscription.double_charge_possible': 'Possível cobrança em dobro no cartão',
  'subscription.card_amount_mismatch': 'Cartão: valor cobrado diferente do esperado',
  'subscription.card_late_payment': 'Cartão: cobrança de assinatura substituída ou cancelada',
  'subscription.card_amount_pending': 'Cartão: valor novo não chegou ao Mercado Pago',
  'subscription.card_amount_drift': 'Cartão: valor no Mercado Pago diferente do esperado',
  'subscription.card_payment_reversed': 'Cartão: cobrança estornada, contestada ou em mediação',
  'subscription.card_payment_reversal_resolved': 'Cartão: mediação encerrada a favor da plataforma',
  'subscription.card_foreign_preapproval': 'Cartão: assinatura do Mercado Pago de outra referência',
} as const satisfies Record<string, string>;

export type SubscriptionAlertAction = keyof typeof SUBSCRIPTION_ALERT_LABEL;

export const SUBSCRIPTION_ALERT_ACTIONS = Object.keys(
  SUBSCRIPTION_ALERT_LABEL,
) as SubscriptionAlertAction[];

/** O rótulo da ação; a própria ação se a lista não a conhece (não deixa o texto vazio). */
export function subscriptionAlertLabel(action: string): string {
  return (SUBSCRIPTION_ALERT_LABEL as Record<string, string>)[action] ?? action;
}
