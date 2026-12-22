'use client';

import { CircleCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import {
  EMPTY_FICHA_DOCUMENTS,
  FICHA_FORM_FIELDS,
  FichaFields,
  type FichaValues,
} from '@/components/ficha/ficha-fields';
import { CheckboxField } from '@/components/form/checkbox-field';
import { FieldErrorText } from '@/components/form/field-error-text';
import { FormAlert } from '@/components/form/form-alert';
import { SubmitButton } from '@/components/form/submit-button';
import { useActionForm } from '@/components/form/use-action-form';
import type { DomainOption, FnrhDomains } from '@/modules/guests/fnrh-domains';

import { submitPrecheckinAction } from './actions';

/** Aviso de recebido: o mesmo da página quando o link já foi usado. */
export function PrecheckinReceived({ hotelName }: { hotelName: string }) {
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-5 sm:p-6"
    >
      <p className="flex items-center gap-2 font-heading text-2xl font-semibold tracking-tight">
        <CircleCheck aria-hidden="true" className="size-6 shrink-0 text-primary" />
        Recebido, obrigado!
      </p>
      <p className="text-base leading-relaxed text-pretty text-muted-foreground">
        Sua ficha chegou para a equipe de {hotelName}. Na chegada é só apresentar um documento com
        foto. Se precisar corrigir algum dado, fale com a recepção.
      </p>
    </div>
  );
}

export function PrecheckinForm({
  token,
  hotelName,
  checkIn,
  values,
  countries,
  domains,
  consentVersion,
}: {
  token: string;
  hotelName: string;
  checkIn: string;
  values: FichaValues;
  countries: readonly DomainOption[];
  domains: FnrhDomains;
  consentVersion: string;
}) {
  const [done, setDone] = useState(false);
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    submitPrecheckinAction.bind(null, token),
    { fields: [...FICHA_FORM_FIELDS, 'consent'], onSuccess: () => setDone(true) },
  );
  const top = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (done) top.current?.scrollIntoView({ block: 'start' });
  }, [done]);

  if (done) {
    return (
      <div ref={top}>
        <PrecheckinReceived hotelName={hotelName} />
      </div>
    );
  }

  return (
    <form {...formProps} aria-label="Ficha de hóspede" className="flex flex-col gap-8">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <FichaFields
        values={values}
        documents={EMPTY_FICHA_DOCUMENTS}
        checkIn={checkIn}
        countries={countries}
        domains={domains}
        fieldErrors={fieldErrors}
        self
      />
      <div className="flex flex-col gap-1">
        <CheckboxField
          name="consent"
          label={`Autorizo ${hotelName} a usar estes dados para a minha hospedagem.`}
          description={
            <>
              Eles servem para o registro obrigatório de hóspedes (FNRH) e ficam guardados com
              segurança, com os documentos cifrados. Termo versão {consentVersion}.
            </>
          }
          aria-invalid={fieldErrors.consent ? true : undefined}
          aria-describedby={fieldErrors.consent ? 'consent-error' : undefined}
        />
        {fieldErrors.consent ? (
          <FieldErrorText id="consent-error">{fieldErrors.consent}</FieldErrorText>
        ) : null}
      </div>
      <SubmitButton pending={pending} pendingLabel="Enviando..." className="w-full sm:w-fit">
        Enviar ficha
      </SubmitButton>
    </form>
  );
}
