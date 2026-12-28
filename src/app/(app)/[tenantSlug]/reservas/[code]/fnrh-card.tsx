import { CircleAlert, Landmark } from 'lucide-react';
import Link from 'next/link';

import {
  FNRH_CONNECT_HINT,
  FNRH_RECONNECT_HINT,
  missingCompanionsText,
  type ReservationFnrhView,
} from '@/modules/fnrh/view';

import { dateTimeIn } from '../_lib/labels';
import {
  CancelFnrhForm,
  ExcludeFnrhGuestForm,
  ResubmitFnrhForm,
  SubmitFnrhForm,
} from './fnrh-card-forms';

const LINK =
  'inline-flex min-h-11 items-center rounded-md text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring';

/**
 * Cartão "Ficha no governo (FNRH)" da ficha da reserva (spec 5B §5.3.4): uma linha por hóspede
 * com o status em palavras (nunca só cor) e a data do último envio; "Enviar ao governo",
 * "Reenviar" (envio com erro), "Não enviar" (com motivo, `reservations.write`) e "Não enviar
 * este hóspede ao governo" (acompanhante). Sem conexão, o aviso para conectar (o link só para
 * quem tem `settings.manage`).
 */
export function FnrhCard({
  tenantSlug,
  reservationId,
  view,
  timezone,
}: {
  tenantSlug: string;
  reservationId: string;
  view: ReservationFnrhView;
  timezone: string;
}) {
  const settings = `/${tenantSlug}/configuracoes/fnrh`;
  const { register } = view;
  return (
    <section aria-labelledby="fnrh" data-field="fnrh-card" className="flex flex-col gap-3">
      <h2 id="fnrh" className="flex items-center gap-2 text-xl font-semibold tracking-tight">
        <Landmark aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />
        Ficha no governo (FNRH)
      </h2>

      {!view.available ? (
        <p className="text-sm text-muted-foreground">
          O envio da ficha ao governo não está configurado neste servidor.
        </p>
      ) : view.connection === 'NONE' ? (
        <p className="text-sm text-muted-foreground" data-field="fnrh-connect-hint">
          {view.canConfigure ? (
            <Link className={LINK} href={settings}>
              {FNRH_CONNECT_HINT}
            </Link>
          ) : (
            `${FNRH_CONNECT_HINT}. Peça ao dono ou ao gerente.`
          )}
        </p>
      ) : view.connection === 'NEEDS_RECONNECT' ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-lg border border-warning bg-warning-soft px-3.5 py-3 text-sm"
        >
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>
            {FNRH_RECONNECT_HINT}{' '}
            {view.canConfigure ? (
              <Link className={LINK} href={settings}>
                Conectar de novo
              </Link>
            ) : null}
          </span>
        </p>
      ) : null}

      <ul
        aria-label="Hóspedes no envio ao governo"
        className="flex flex-col divide-y divide-border"
      >
        {view.guests.map((g) => (
          <li
            key={g.guestId}
            data-field="fnrh-guest"
            className="flex flex-col gap-1 py-2.5 text-sm first:pt-0 last:pb-0"
          >
            <span className="flex flex-wrap items-center gap-x-2">
              <span className="font-medium">{g.firstName || 'Hóspede'}</span>
              {g.isPrimary ? <span className="text-muted-foreground">(principal)</span> : null}
            </span>
            <span data-field="fnrh-status">{g.statusText}</span>
            {g.lastSentAt ? (
              <span className="text-muted-foreground tabular-nums">
                Último envio em {dateTimeIn(g.lastSentAt, timezone)}
              </span>
            ) : null}
            {g.submission?.status === 'FAILED' ? (
              <ResubmitFnrhForm
                tenantSlug={tenantSlug}
                submissionId={g.submission.id}
                label={`Reenviar ${g.firstName || 'o hóspede'} ao governo`}
              />
            ) : null}
            {g.submission && view.canWrite ? (
              <CancelFnrhForm
                tenantSlug={tenantSlug}
                submissionId={g.submission.id}
                label={`Não enviar ${g.firstName || 'o hóspede'} desta vez`}
              />
            ) : null}
            {g.canExclude ? (
              <ExcludeFnrhGuestForm
                tenantSlug={tenantSlug}
                reservationId={reservationId}
                guestId={g.guestId}
                firstName={g.firstName}
              />
            ) : null}
          </li>
        ))}
      </ul>

      {view.missingCompanions > 0 ? (
        <p className="text-sm text-muted-foreground" data-field="fnrh-missing">
          {missingCompanionsText(view.missingCompanions)}. Isso não trava o envio: vão os hóspedes
          cadastrados.
        </p>
      ) : null}

      {register?.status === 'FAILED' ? (
        <ResubmitFnrhForm
          tenantSlug={tenantSlug}
          submissionId={register.id}
          label="Reenviar a ficha da reserva ao governo"
        />
      ) : null}
      {register &&
      view.canWrite &&
      (register.status === 'PENDING' ||
        register.status === 'BLOCKED' ||
        register.status === 'FAILED') ? (
        <CancelFnrhForm
          tenantSlug={tenantSlug}
          submissionId={register.id}
          label="Não enviar a ficha da reserva ao governo"
        />
      ) : null}
      {view.canSubmit ? (
        <SubmitFnrhForm tenantSlug={tenantSlug} reservationId={reservationId} />
      ) : null}
    </section>
  );
}
