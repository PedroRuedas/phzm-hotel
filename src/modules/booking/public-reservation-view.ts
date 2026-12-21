/**
 * Página da reserva do hóspede (`/reservar/<slug>/r/<token>`), sem sessão: o token é a
 * única credencial. A busca pelo token roda dentro do hotel do slug (`withTenant` + filtro
 * por `tenantId`), então o token de outro hotel nunca é encontrado: slug inexistente, token
 * malformado, token de outro hotel e token inexistente dão o mesmo `null` (a página responde
 * 404 igual nos quatro casos).
 *
 * A view mostra só o que o hóspede precisa para pagar e conferir: nada de id interno, o
 * e-mail mascarado e nenhum telefone. Os dados Pix do hotel saem só enquanto a reserva
 * está `PENDING` (depois disso não há o que pagar pela página).
 */
import { getBrand } from '@/brands/registry';
import type { HotelBrand } from '@/brands/types';
import { fromDbDate, type LocalDate, diffDays } from '@/lib/dates';
import { getMpAccess } from '@/modules/payments/mp-access';
import { paymentModeOf, type PaymentMode } from '@/modules/payments/pix';
import { syncStalePixForReservation } from '@/modules/payments/pix-poll';
import type { SyncDeps } from '@/modules/payments/sync';
import { CancellationPolicy } from '@/modules/rates/policy';
import { getSettings, type SettingsView } from '@/modules/settings/settings';
import { withTenant } from '@/server/db/tenant';

import { enforceSearchLimit, isReservationViewStatus, tenantIdBySlug } from './public-search';

/** O token tem 32 bytes em base64url: 43 caracteres de [A-Za-z0-9_-]. */
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export function isPublicTokenFormat(token: string): boolean {
  return TOKEN_FORMAT.test(token);
}

export type PublicReservationStatus =
  'PENDING' | 'CONFIRMED' | 'CHECKED_IN' | 'CHECKED_OUT' | 'CANCELLED' | 'NO_SHOW' | 'EXPIRED';

export interface PublicReservationView {
  code: string;
  status: PublicReservationStatus;
  /** ISO 8601; null quando a reserva não tem prazo. */
  holdExpiresAt: string | null;
  /** Centavos. */
  depositAmount: number;
  /** Centavos. */
  total: number;
  stays: {
    roomTypeName: string;
    checkIn: LocalDate;
    checkOut: LocalDate;
    nights: number;
    adults: number;
    children: number;
  }[];
  guest: { name: string; email: string | null };
  /** Como o hotel recebe agora: Pix do Mercado Pago (QR), chave manual ou nenhum. */
  paymentMode: PaymentMode;
  /**
   * Pix do Mercado Pago desta reserva, só enquanto `PENDING` (`null` fora disso e quando o
   * hotel não recebe pelo MP e não há QR emitido):
   * - `READY`: QR emitido e aberto (`mpPix`); vale mesmo se a conexão cair depois, para o
   *   hóspede não pagar duas vezes;
   * - `NEEDS_PAYER`: ainda sem Pix e sem CPF (ou e-mail) guardado: a página pede;
   * - `FAILED`: o MP não gerou o Pix: "Tentar de novo".
   * - `UNAVAILABLE`: sem QR aberto e o hotel não tem como receber agora (conta do MP caiu e
   *   não há chave manual): o hóspede fala com o hotel para combinar o pagamento.
   * - `IN_REVIEW`: o MP diz que um Pix desta reserva foi pago, mas o valor não bateu e o hotel
   *   precisa conferir: sem QR, sem chave e sem "Tentar de novo" (ninguém paga duas vezes).
   */
  pixState: 'READY' | 'NEEDS_PAYER' | 'FAILED' | 'UNAVAILABLE' | 'IN_REVIEW' | null;
  /** QR (PNG em base64) e copia-e-cola do Pix aberto, com o vencimento (ISO 8601). */
  mpPix: { qrCode: string; qrCodeBase64: string | null; expiresAt: string | null } | null;
  /** O cadastro não tem e-mail: o formulário do pagador pede. */
  needsEmail: boolean;
  /** Chave manual do hotel: só enquanto `PENDING` e sem QR do MP na tela. */
  pix: {
    key: string;
    keyType: NonNullable<SettingsView['pixKeyType']>;
    holderName: string | null;
  } | null;
  policy: CancellationPolicy;
  hotel: {
    name: string;
    brand: HotelBrand | null;
    whatsappContact: string | null;
    /** Fuso IANA do hotel: a hora do prazo é mostrada nele (igual no servidor e no navegador). */
    timezone: string;
  };
}

/**
 * `joana.lima@gmail.com` → `j***@g***.com`: primeira letra do usuário e do domínio, e o
 * sufixo do domínio a partir do primeiro ponto.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  const user = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.indexOf('.');
  const host = dot === -1 ? domain : domain.slice(0, dot);
  const suffix = dot === -1 ? '' : domain.slice(dot);
  return `${user[0]}***@${host[0] ?? ''}***${suffix}`;
}

type PixRow = {
  status: string;
  orphan: boolean;
  providerStatus: string | null;
  qrCode: string | null;
  qrCodeBase64: string | null;
  expiresAt: Date | null;
};

/** Estado do Pix do MP pelas linhas PIX_MP da reserva (mais recente primeiro). */
function mpPixState(
  pending: boolean,
  mode: PaymentMode,
  rows: PixRow[],
  hasPayer: boolean,
): {
  pixState: PublicReservationView['pixState'];
  open: (PixRow & { qrCode: string }) | null;
} {
  if (!pending) return { pixState: null, open: null };
  // Pix já pago com valor divergente (vira "Pix sem quarto"; linhas antigas ficaram PENDING
  // com o MP dizendo approved): o QR nunca volta para a tela e o hotel entra em contato.
  if (
    rows.some(
      (p) =>
        (p.status === 'PENDING' && p.providerStatus === 'approved') ||
        (p.status === 'APPROVED' && p.orphan),
    )
  ) {
    return { pixState: 'IN_REVIEW', open: null };
  }
  const open = rows.find((p): p is PixRow & { qrCode: string } =>
    Boolean(p.status === 'PENDING' && p.qrCode),
  );
  // QR emitido continua valendo mesmo que a conexão tenha caído (decisão 7 da spec).
  if (open) return { pixState: 'READY', open };
  // Nem MP nem chave: nada para pagar na página, mas o hóspede precisa saber o que fazer.
  if (mode === 'NONE') return { pixState: 'UNAVAILABLE', open: null };
  if (mode !== 'MP') return { pixState: null, open: null };
  // Com pagador guardado, o Pix já devia existir: o MP falhou (ou a criação parou no meio),
  // e "Tentar de novo" resolve. Sem pagador, a página pede o CPF.
  return { pixState: hasPayer ? 'FAILED' : 'NEEDS_PAYER', open: null };
}

/**
 * Reserva do site pelo token, dentro do hotel do slug. Não exige que o hotel ainda aceite
 * reservas pelo site: quem já reservou continua vendo a sua. Hotel suspenso ou restrito dá
 * `null`, como nas outras páginas públicas.
 */
export async function getPublicReservationView(
  slug: string,
  token: string,
): Promise<PublicReservationView | null> {
  if (!TOKEN_FORMAT.test(token)) return null;
  const tenantId = await tenantIdBySlug(slug);
  if (!tenantId) return null;

  // Fora da transação da leitura: `getMpAccess` abre a sua.
  const mpConnected = (await getMpAccess(tenantId)) !== null;

  return withTenant(tenantId, async (tx) => {
    const reservation = await tx.reservation.findFirst({
      where: { tenantId, publicToken: token },
      select: {
        code: true,
        status: true,
        holdExpiresAt: true,
        depositAmount: true,
        total: true,
        policySnapshot: true,
        guest: { select: { name: true, email: true, cpfEnc: true } },
        payments: {
          where: { method: 'PIX_MP', kind: 'DEPOSIT' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            status: true,
            orphan: true,
            providerStatus: true,
            qrCode: true,
            qrCodeBase64: true,
            expiresAt: true,
          },
        },
        stays: {
          orderBy: [{ checkIn: 'asc' }, { id: 'asc' }],
          select: {
            checkIn: true,
            checkOut: true,
            adults: true,
            children: true,
            room: { select: { roomType: { select: { name: true } } } },
          },
        },
      },
    });
    if (!reservation) return null;
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { name: true, brandKey: true, status: true, timezone: true },
    });
    if (!isReservationViewStatus(tenant.status)) return null;
    const settings = await getSettings(tx, tenantId);
    const pending = reservation.status === 'PENDING';
    // Suspenso: a página fica só para leitura (D11), sem oferecer Pix novo nem a chave.
    const suspended = tenant.status === 'SUSPENDED';
    const paymentMode = suspended ? 'NONE' : paymentModeOf(mpConnected, settings);
    const { pixState, open } = mpPixState(
      pending,
      paymentMode,
      reservation.payments,
      Boolean(reservation.guest.cpfEnc && reservation.guest.email),
    );

    return {
      code: reservation.code,
      status: reservation.status,
      holdExpiresAt: reservation.holdExpiresAt?.toISOString() ?? null,
      depositAmount: reservation.depositAmount,
      total: reservation.total,
      stays: reservation.stays.map((s) => {
        const checkIn = fromDbDate(s.checkIn);
        const checkOut = fromDbDate(s.checkOut);
        return {
          roomTypeName: s.room.roomType.name,
          checkIn,
          checkOut,
          nights: diffDays(checkIn, checkOut),
          adults: s.adults,
          children: s.children,
        };
      }),
      guest: {
        name: reservation.guest.name,
        email: reservation.guest.email ? maskEmail(reservation.guest.email) : null,
      },
      paymentMode,
      pixState,
      mpPix: open
        ? {
            qrCode: open.qrCode,
            qrCodeBase64: open.qrCodeBase64,
            expiresAt: open.expiresAt?.toISOString() ?? null,
          }
        : null,
      needsEmail: !reservation.guest.email,
      pix:
        pending &&
        !suspended &&
        pixState !== 'READY' &&
        pixState !== 'IN_REVIEW' &&
        settings.pixKey &&
        settings.pixKeyType
          ? {
              key: settings.pixKey,
              keyType: settings.pixKeyType,
              holderName: settings.pixHolderName,
            }
          : null,
      policy: CancellationPolicy.parse(reservation.policySnapshot),
      hotel: {
        name: tenant.name,
        brand: getBrand(tenant.brandKey),
        whatsappContact: settings.whatsappContact,
        timezone: tenant.timezone,
      },
    };
  });
}

/**
 * Só o status e o prazo, para o polling da página de pagamento. Consome o MESMO limite da
 * busca (`enforceSearchLimit`): um IP não ganha uma segunda cota consultando a reserva.
 * `RateLimitedError` acima dele; token alheio ou inexistente → null.
 *
 * Reserva `PENDING` com Pix do MP aberto: antes de responder, confere o Pix no MP (no máximo
 * a cada 10 s, `syncStalePixForReservation`), para a tela ver a confirmação na mesma
 * consulta. Uma falha nessa conferência nunca derruba a resposta: vale o estado atual.
 */
export async function getPublicReservationStatus(
  slug: string,
  token: string,
  ip: string,
  deps: SyncDeps = {},
): Promise<{ status: PublicReservationStatus; holdExpiresAt: string | null } | null> {
  await enforceSearchLimit(ip);
  if (!TOKEN_FORMAT.test(token)) return null;
  const tenantId = await tenantIdBySlug(slug);
  if (!tenantId) return null;
  const read = () =>
    withTenant(tenantId, async (tx) => {
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { status: true },
      });
      if (!isReservationViewStatus(tenant.status)) return null;
      return tx.reservation.findFirst({
        where: { tenantId, publicToken: token },
        select: { id: true, status: true, holdExpiresAt: true },
      });
    });
  let row = await read();
  if (!row) return null;
  if (row.status === 'PENDING') {
    let synced = false;
    try {
      synced = await syncStalePixForReservation(tenantId, row.id, deps);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'payments.poll_sync_failed',
          tenantId,
          code: error instanceof Error ? error.name : 'unknown',
        }),
      );
    }
    if (synced) row = (await read()) ?? row;
  }
  return { status: row.status, holdExpiresAt: row.holdExpiresAt?.toISOString() ?? null };
}
