/**
 * Formas de pagamento que o balcão lança à mão (o `PIX_MP` chega pelo provedor). Sem
 * dependência de servidor: o serviço (`payments.ts`) e os formulários usam a mesma lista.
 */
export const DESK_PAYMENT_METHODS = ['CASH', 'CARD_DESK', 'PIX_MANUAL', 'TRANSFER'] as const;
