import { CircleCheck, Clock } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { forbidden } from 'next/navigation';

import { addDays, todayIn } from '@/lib/dates';
import { brDate } from '@/modules/messages/enqueue';
import { TEMPLATES, previewText, type TemplateName } from '@/modules/messages/templates';
import { getMessageSettingsScreen } from '@/modules/settings/settings';
import { whatsappConfigured } from '@/modules/whatsapp/api/get-client';
import { can } from '@/server/auth/permissions';
import { getTenantContext, hotelDisplayName } from '@/server/tenant-context';

import { MessageSettingsForm } from './message-settings-form';

export async function generateMetadata({
  params,
}: PageProps<'/[tenantSlug]/configuracoes/mensagens'>): Promise<Metadata> {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  return { title: `Mensagens · ${hotelDisplayName(ctx)}` };
}

/** Os avisos da prévia, com por onde cada um sai. */
const PREVIEWS: ReadonlyArray<{ template: TemplateName; channels: string }> = [
  { template: 'reserva_confirmada', channels: 'WhatsApp e e-mail' },
  { template: 'lembrete_checkin', channels: 'WhatsApp e e-mail' },
  { template: 'pre_checkin', channels: 'WhatsApp e e-mail' },
  { template: 'link_pagamento', channels: 'WhatsApp e e-mail' },
  { template: 'pos_estadia_avaliacao', channels: 'Só WhatsApp' },
];

export default async function MessagesSettingsPage({
  params,
}: PageProps<'/[tenantSlug]/configuracoes/mensagens'>) {
  const { tenantSlug } = await params;
  const ctx = await getTenantContext(tenantSlug);
  if (!can(ctx.role, 'settings.manage')) forbidden();
  const { settings, checkInTime } = await getMessageSettingsScreen(await headers(), tenantSlug);
  const whatsappActive = whatsappConfigured();

  // Prévia com uma reserva de exemplo que chega daqui a `reminderDaysBefore` dias.
  const arrival = addDays(todayIn(ctx.tenant.timezone, new Date()), settings.reminderDaysBefore);
  const sample: Record<string, string> = {
    nome: 'Ana',
    codigo: 'ABC234',
    hotel: hotelDisplayName(ctx),
    entrada: brDate(arrival),
    saida: brDate(addDays(arrival, 2)),
    hora: checkInTime,
    instrucoes: settings.arrivalInstructions ?? '',
  };

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Mensagens</h1>
        <p className="text-base text-muted-foreground">
          Os avisos que {ctx.tenant.name} manda ao hóspede pelo WhatsApp e por e-mail.
        </p>
      </header>

      <section
        aria-labelledby="secao-whatsapp"
        className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-5 sm:p-7"
      >
        <h2 id="secao-whatsapp" className="text-xl font-semibold tracking-tight">
          WhatsApp do Phzm
        </h2>
        <p className="flex items-start gap-2 text-[0.9375rem]">
          {whatsappActive ? (
            <>
              <CircleCheck aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-primary" />
              <span>
                <strong className="font-semibold">Ativo.</strong> Quem autorizou recebe os avisos
                pelo WhatsApp, e quem tem e-mail recebe também por e-mail.
              </span>
            </>
          ) : (
            <>
              <Clock aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
              <span>Em preparação: por enquanto, os avisos vão por e-mail</span>
            </>
          )}
        </p>
      </section>

      <MessageSettingsForm tenantSlug={tenantSlug} settings={settings} />

      <section
        aria-labelledby="secao-previa"
        className="flex flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-7"
      >
        <div className="flex flex-col gap-1">
          <h2 id="secao-previa" className="text-xl font-semibold tracking-tight">
            Prévia dos avisos
          </h2>
          <p className="text-sm text-muted-foreground">
            Como cada aviso chega ao hóspede, com uma reserva de exemplo. Salve para ver as
            instruções novas.
          </p>
        </div>
        <ul className="flex flex-col gap-4">
          {PREVIEWS.map(({ template, channels }) => (
            <li key={template} className="flex flex-col gap-1.5">
              <p className="text-[0.9375rem] font-medium">
                {TEMPLATES[template].label}{' '}
                <span className="font-normal text-muted-foreground">· {channels}</span>
              </p>
              <p className="rounded-lg border border-input bg-muted/40 px-3 py-2.5 text-sm break-words">
                {previewText(template, sample)}
              </p>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
