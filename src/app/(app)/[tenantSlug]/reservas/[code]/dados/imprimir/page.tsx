import { ChevronLeft } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { forbidden, notFound, redirect } from 'next/navigation';

import { Button } from '@/components/ui/button';
import { formatPhone } from '@/lib/phone';
import { formatBRL } from '@/lib/money';
import { LOCAL_LABELS } from '@/modules/guests/fnrh-domains';
import { exportReservationGuests, type GuestExport } from '@/modules/guests/lgpd';
import { MESSAGE_STATUS_TEXT, messageLabel } from '@/modules/messages/view';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/server/auth/errors';

import { STATUS, shortDate } from '../../../../mapa/labels';
import {
  DOCUMENT_KINDS,
  PAYMENT_KINDS,
  PAYMENT_METHODS,
  PAYMENT_STATUS,
  SENSITIVE_CONSENTED_BY,
  dateTimeIn,
} from '../../../_lib/labels';
import { PrintButton } from './print-button';

export const metadata: Metadata = { title: 'Dados do hóspede' };

type Load = { ok: true; code: string; data: GuestExport } | { ok: false; error: unknown };

async function load(tenantSlug: string, code: string, extra: string[]): Promise<Load> {
  try {
    const result = await exportReservationGuests(
      await headers(),
      tenantSlug,
      code,
      extra,
      new Date(),
      { format: 'print' },
    );
    return { ok: true, ...result };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Uma linha "rótulo: valor"; sem valor, não aparece. */
function Item({ label, value }: { label: string; value: string | null | undefined }) {
  if (!value) return null;
  return (
    <div className="flex flex-col gap-0.5 break-inside-avoid">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-base break-words">{value}</dd>
    </div>
  );
}

const isoDate = (d: string | null) =>
  d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : null;

/** Código oficial da FNRH → rótulo em pt-BR (código novo do governo sai como veio). */
const domainLabel = (domain: keyof typeof LOCAL_LABELS, code: string | null) =>
  code ? (LOCAL_LABELS[domain][code] ?? code) : null;

const FORMATS: Record<string, string> = {
  'image/jpeg': 'JPEG',
  'image/png': 'PNG',
  'image/webp': 'WebP',
  'application/pdf': 'PDF',
};

/** "820 KB", "1,4 MB". */
function fileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} MB`;
}

/**
 * Versão para imprimir dos dados do hóspede (mesmo conteúdo do JSON, Fase 5B §5.6: dados
 * pessoais, consentimentos, dados opcionais, registro das fotos de documento, avisos enviados e
 * reservas), só
 * com `guests.export_delete`. O PDF sai pelo "Imprimir → Salvar como PDF" do navegador; na
 * impressão só esta folha aparece (sem a navegação do painel). Abrir a página audita
 * `guest.exported` (formato `print`) e, por hóspede com dados opcionais, `guest.sensitive_viewed`
 * (motivo `EXPORT`): a folha mostra esses valores.
 */
export default async function GuestDataPrintPage({
  params,
  searchParams,
}: PageProps<'/[tenantSlug]/reservas/[code]/dados/imprimir'>) {
  const { tenantSlug, code } = await params;
  const raw = (await searchParams).guest;
  const extra = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter(Boolean);
  const result = await load(tenantSlug, code, extra);
  if (!result.ok) {
    const { error } = result;
    if (error instanceof UnauthorizedError) {
      const back = `/${encodeURIComponent(tenantSlug)}/reservas/${encodeURIComponent(code)}`;
      redirect(`/entrar?next=${encodeURIComponent(back)}`);
    }
    if (error instanceof ForbiddenError) forbidden();
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const { data } = result;
  const tz = data.hotel.timezone;
  const at = (iso: string | null) => (iso ? dateTimeIn(new Date(iso), tz) : null);

  return (
    <div className="flex flex-col gap-8">
      {/* Na impressão, só a folha: some a navegação do painel. */}
      <style>{`@media print {
  body * { visibility: hidden; }
  #folha-dados, #folha-dados * { visibility: visible; }
  #folha-dados { position: absolute; inset: 0 auto auto 0; width: 100%; }
}`}</style>
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <Button asChild variant="ghost" className="-ml-3 px-3">
          <Link href={`/${tenantSlug}/reservas/${result.code}`}>
            <ChevronLeft aria-hidden="true" />
            Voltar à reserva
          </Link>
        </Button>
        <PrintButton />
      </div>

      <article id="folha-dados" className="flex flex-col gap-8">
        <header className="flex flex-col gap-1">
          <h1 className="text-3xl font-semibold tracking-tight">Dados do hóspede</h1>
          <p className="text-sm text-muted-foreground">
            {data.hotel.name} · gerado em {at(data.exportedAt)} · reserva {result.code}
          </p>
        </header>

        {data.guests.map((g, i) => (
          <section
            key={i}
            aria-labelledby={`hospede-${i}`}
            className="flex flex-col gap-5 border-t border-border pt-6"
          >
            <h2 id={`hospede-${i}`} className="text-xl font-semibold tracking-tight">
              {g.personal.name}
            </h2>
            <dl className="grid gap-4 sm:grid-cols-2">
              <Item label="Nome social" value={g.personal.socialName} />
              <Item
                label="WhatsApp"
                value={g.personal.phone ? formatPhone(g.personal.phone) : null}
              />
              <Item label="E-mail" value={g.personal.email} />
              <Item label="Nascimento" value={isoDate(g.personal.birthDate)} />
              <Item label="Gênero" value={g.personal.gender} />
              <Item label="Nacionalidade" value={g.personal.nationalityCountry} />
              <Item label="País de residência" value={g.personal.residenceCountry} />
              <Item label="CPF" value={g.personal.cpf} />
              <Item
                label="Documento"
                value={
                  g.personal.documentNumber
                    ? `${g.personal.documentType ?? ''} ${g.personal.documentNumber}`.trim()
                    : null
                }
              />
              <Item label="Documento do responsável" value={g.personal.guardianDocument} />
              <Item
                label="Endereço"
                value={
                  [
                    g.personal.street,
                    g.personal.number,
                    g.personal.complement,
                    g.personal.district,
                    g.personal.cityName,
                    g.personal.state,
                    g.personal.zipCode,
                  ]
                    .filter(Boolean)
                    .join(', ') || null
                }
              />
              <Item label="Observações" value={g.personal.notes} />
              <Item label="Cadastro" value={at(g.personal.createdAt)} />
              <Item label="Anonimizado em" value={at(g.personal.anonymizedAt)} />
              <Item
                label="Consentimento"
                value={
                  g.consent.version
                    ? `Versão ${g.consent.version}${g.consent.at ? `, em ${at(g.consent.at)}` : ''}`
                    : null
                }
              />
              <Item
                label="Avisos pelo WhatsApp"
                value={
                  g.consent.whatsapp.optInAt
                    ? `Autorizou em ${at(g.consent.whatsapp.optInAt)}${g.consent.whatsapp.optInVersion ? ` (versão ${g.consent.whatsapp.optInVersion})` : ''}${g.consent.whatsapp.optOutAt ? `; pediu para parar em ${at(g.consent.whatsapp.optOutAt)}` : ''}`
                    : g.consent.whatsapp.optOutAt
                      ? `Pediu para parar em ${at(g.consent.whatsapp.optOutAt)}`
                      : null
                }
              />
            </dl>
            {g.consent.precheckins.length > 0 ? (
              <ul className="flex flex-col gap-1 text-sm">
                {g.consent.precheckins.map((p) => (
                  <li key={p.reservationCode}>
                    Pré-check-in da reserva {p.reservationCode}
                    {p.submittedAt
                      ? `: ficha enviada em ${at(p.submittedAt)}, consentimento versão ${p.version ?? 'não registrada'}.`
                      : ': link emitido, ficha não enviada.'}
                  </li>
                ))}
              </ul>
            ) : null}

            {g.sensitive ? (
              <div className="flex flex-col gap-3 break-inside-avoid">
                <h3 className="text-base font-semibold">Dados opcionais</h3>
                <dl className="grid gap-4 sm:grid-cols-2">
                  <Item
                    label="Raça ou cor"
                    value={domainLabel('pessoas/racas', g.sensitive.race) ?? 'Não informado'}
                  />
                  <Item
                    label="Deficiência"
                    value={
                      domainLabel('pessoas/opcao_deficiencia', g.sensitive.disability) ??
                      'Não informado'
                    }
                  />
                  <Item
                    label="Tipo de deficiência"
                    value={domainLabel('pessoas/tipos_deficiencia', g.sensitive.disabilityType)}
                  />
                  <Item
                    label="Autorização"
                    value={`Versão ${g.sensitive.consentVersion}, em ${at(g.sensitive.consentAt)}, ${SENSITIVE_CONSENTED_BY[g.sensitive.consentedBy]}`}
                  />
                </dl>
              </div>
            ) : null}

            {g.documents.length > 0 ? (
              <div className="flex flex-col gap-2 break-inside-avoid">
                <h3 className="text-base font-semibold">Fotos de documento</h3>
                <p className="text-sm text-muted-foreground">
                  Só o registro de cada foto; o arquivo não vai nesta cópia.
                </p>
                <ul className="flex flex-col gap-1 text-sm">
                  {g.documents.map((d, j) => (
                    <li key={j} className="break-words">
                      {DOCUMENT_KINDS[d.kind as keyof typeof DOCUMENT_KINDS] ?? d.kind},{' '}
                      {FORMATS[d.mime] ?? d.mime}, {fileSize(d.sizeBytes)}, enviada em{' '}
                      {at(d.createdAt)}
                      {d.deletedAt ? `, apagada em ${at(d.deletedAt)}` : ''}
                      {d.sha256 ? (
                        <>
                          {' '}
                          · SHA-256 <span className="font-mono text-xs break-all">{d.sha256}</span>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {g.messages.length > 0 ? (
              <div className="flex flex-col gap-2 break-inside-avoid">
                <h3 className="text-base font-semibold">Avisos enviados</h3>
                <ul className="flex flex-col gap-1 text-sm">
                  {g.messages.map((m, j) => (
                    <li key={j} className="break-words">
                      {messageLabel(m.template)}, {m.channel === 'WHATSAPP' ? 'WhatsApp' : 'e-mail'}
                      {m.toLast4 ? ` (final ${m.toLast4})` : ''}: {MESSAGE_STATUS_TEXT[m.status]},
                      criado em {at(m.createdAt)}
                      {m.sentAt ? `, enviado em ${at(m.sentAt)}` : ''}
                      {m.deliveredAt ? `, entregue em ${at(m.deliveredAt)}` : ''}
                      {m.readAt ? `, lido em ${at(m.readAt)}` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {g.reservations.map((r) => (
              <div
                key={r.code}
                className="flex flex-col gap-3 rounded-lg border border-border p-4 break-inside-avoid"
              >
                <h3 className="text-base font-semibold">
                  Reserva <span className="tabular-nums">{r.code}</span> · {STATUS[r.status].label}{' '}
                  · total <span className="tabular-nums">{formatBRL(r.total)}</span>
                </h3>
                <p className="text-sm">
                  {r.primary ? 'Hóspede principal' : 'Acompanhante'}
                  {r.companions.length > 0
                    ? ` · também nesta cópia: ${r.companions.map((c) => c.name).join(', ')}`
                    : ''}
                </p>
                {r.notes ? (
                  <p className="text-sm whitespace-pre-line">
                    <span className="font-medium">Observações:</span> {r.notes}
                  </p>
                ) : null}
                <ul className="flex flex-col gap-1 text-sm">
                  {r.stays.map((s, j) => (
                    <li key={j}>
                      Quarto {s.roomName}: {shortDate(s.checkIn)} a {shortDate(s.checkOut)},{' '}
                      <span className="tabular-nums">{formatBRL(s.total)}</span>
                    </li>
                  ))}
                </ul>
                {r.charges.length > 0 ? (
                  <div className="flex flex-col gap-1 text-sm">
                    <p className="font-medium">Consumos</p>
                    <ul className="flex flex-col gap-1">
                      {r.charges.map((c, j) => (
                        <li key={j}>
                          {c.quantity} × {c.description}:{' '}
                          <span className="tabular-nums">{formatBRL(c.amount)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {r.payments.length > 0 ? (
                  <div className="flex flex-col gap-1 text-sm">
                    <p className="font-medium">Pagamentos</p>
                    <ul className="flex flex-col gap-1">
                      {r.payments.map((p, j) => (
                        <li key={j}>
                          {PAYMENT_KINDS[p.kind as keyof typeof PAYMENT_KINDS]} em{' '}
                          {PAYMENT_METHODS[p.method as keyof typeof PAYMENT_METHODS]}:{' '}
                          <span className="tabular-nums">{formatBRL(p.amount)}</span> (
                          {PAYMENT_STATUS[p.status as keyof typeof PAYMENT_STATUS]}
                          {p.approvedAt ? `, ${at(p.approvedAt)}` : ''})
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ))}
          </section>
        ))}
      </article>
    </div>
  );
}
