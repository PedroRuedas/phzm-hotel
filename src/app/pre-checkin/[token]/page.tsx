import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { cache } from 'react';

import { PublicHeader } from '@/app/(public-booking)/reservar/[tenantSlug]/public-header';
import { stayDate } from '@/app/(public-booking)/reservar/[tenantSlug]/_lib/format';
import { brandStyleSheet } from '@/brands/registry';
import { DOCUMENTS_CONSENT_VERSION } from '@/modules/documents/documents';
import { countryOptions } from '@/modules/guests/fnrh-domains';
import { PRECHECKIN_CONSENT_VERSION, findPrecheckin } from '@/modules/guests/precheckin';
import { SENSITIVE_CONSENT_TEXT } from '@/modules/guests/sensitive';

import { PrecheckinForm, PrecheckinReceived } from './precheckin-form';

/*
 * Pré-check-in do hóspede (`/pre-checkin/<token>`). Sem `loading.tsx` de propósito, como a
 * página pública da reserva: ele começaria a resposta antes de a página decidir o 404, e o
 * link inválido sairia com HTTP 200.
 */

/** Memoizado por request: `generateMetadata` e a página buscam o link uma vez. */
const load = cache((token: string) => findPrecheckin(token));

export async function generateMetadata({
  params,
}: PageProps<'/pre-checkin/[token]'>): Promise<Metadata> {
  const { token } = await params;
  const view = await load(token);
  // O link é a credencial do hóspede: fora dos buscadores sempre.
  const robots = { index: false, follow: false };
  if (!view) return { title: 'Página não encontrada', robots };
  return {
    title: { absolute: `Ficha de hóspede · ${view.hotelName}` },
    robots,
    ...(view.brand ? { icons: { icon: view.brand.icon } } : {}),
  };
}

/**
 * Link desconhecido e vencido dão o mesmo 404. Já enviado: "Recebido, obrigado", sem
 * formulário (correções são na recepção).
 */
export default async function PrecheckinPage({ params }: PageProps<'/pre-checkin/[token]'>) {
  const { token } = await params;
  const view = await load(token);
  if (!view) notFound();

  // Nada pré-preenchido: o link pode ter sido repassado, e os dados são do hóspede digitar.
  const values = {
    name: '',
    socialName: '',
    phone: '',
    email: '',
    nationalityCountry: '',
    residenceCountry: '',
    gender: '',
    documentType: '',
    zipCode: '',
    street: '',
    number: '',
    complement: '',
    district: '',
    cityCode: '',
    cityName: '',
    state: '',
    birthDate: '',
    travelReason: '',
    transportMode: '',
  };

  return (
    <div className="flex min-h-[100dvh] flex-col">
      {/* Sem `precedence`: desmonta com a página, e o resto do app volta ao tema do Phzm. */}
      {view.brand ? <style>{brandStyleSheet(view.brand)}</style> : null}
      <PublicHeader name={view.hotelName} brand={view.brand} as="p" compact />
      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-8 px-4 py-8 sm:px-8 sm:py-12">
        <header className="flex flex-col gap-3">
          <h1 className="font-heading text-3xl leading-[1.1] font-semibold tracking-tight text-balance sm:text-4xl">
            {view.firstName ? `Olá, ${view.firstName}!` : 'Olá!'} Vamos adiantar sua ficha?
          </h1>
          <p className="text-base leading-relaxed text-pretty text-muted-foreground">
            Preenchendo agora, sua chegada fica mais rápida: no balcão é só apresentar um documento
            com foto.
          </p>
          <dl className="grid grid-cols-2 gap-3 rounded-xl border border-border bg-card p-4 text-sm sm:grid-cols-3">
            <div className="flex flex-col gap-0.5">
              <dt className="text-muted-foreground">Chegada</dt>
              <dd className="font-medium">{stayDate(view.checkIn)}</dd>
            </div>
            <div className="flex flex-col gap-0.5">
              <dt className="text-muted-foreground">Saída</dt>
              <dd className="font-medium">{stayDate(view.checkOut)}</dd>
            </div>
            <div className="flex flex-col gap-0.5">
              <dt className="text-muted-foreground">Reserva</dt>
              <dd className="font-medium tabular-nums">{view.code}</dd>
            </div>
          </dl>
        </header>
        {view.submitted ? (
          <PrecheckinReceived hotelName={view.hotelName} />
        ) : (
          <PrecheckinForm
            token={token}
            hotelName={view.hotelName}
            checkIn={view.checkIn}
            values={values}
            countries={countryOptions()}
            domains={view.domains}
            consentVersion={PRECHECKIN_CONSENT_VERSION}
            capacity={view.capacity}
            registeredCount={view.registeredCount}
            documentsMode={view.documentsMode}
            documentsConsentVersion={DOCUMENTS_CONSENT_VERSION}
            sensitiveConsentText={SENSITIVE_CONSENT_TEXT}
          />
        )}
      </main>
      <footer className="border-t border-sidebar-border bg-sidebar px-4 py-5 text-sm text-sidebar-foreground">
        <p className="mx-auto w-full max-w-2xl sm:px-4">
          Ficha por <span className="font-heading font-semibold">Phzm Hotel</span>
        </p>
      </footer>
    </div>
  );
}
