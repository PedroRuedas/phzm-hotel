'use client';

import { CircleCheck, ClipboardList, TriangleAlert } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { useActionForm } from '@/components/form/use-action-form';
import { Button } from '@/components/ui/button';
import { formatPhone } from '@/lib/phone';
import {
  DOCUMENT_TYPES,
  type DomainOption,
  GENDERS,
  NATIONALITY_TYPES,
  TRANSPORT_MODES,
  TRAVEL_REASONS,
} from '@/modules/guests/fnrh-domains';
import type { FichaView } from '@/modules/guests/ficha';

import { Overlay, type Surface, surfaceForViewport } from '../../mapa/overlay';
import { fichaIncompleteText } from '../_lib/messages';
import { saveFichaAction } from './actions';

const FIELDS = [
  'name',
  'socialName',
  'phone',
  'email',
  'nationalityType',
  'nationalityCountry',
  'residenceCountry',
  'gender',
  'birthDate',
  'cpf',
  'documentType',
  'documentNumber',
  'zipCode',
  'street',
  'number',
  'complement',
  'district',
  'cityCode',
  'guardianDocument',
  'travelReason',
  'transportMode',
] as const;

/** Opções de um domínio com a primeira linha vazia ("Escolha"). */
function options(
  list: readonly DomainOption[],
  empty = 'Escolha',
): { value: string; label: string }[] {
  return [{ value: '', label: empty }, ...list.map((o) => ({ value: o.code, label: o.label }))];
}

/** Menor de 18 anos na chegada (mesma regra de `isMinorOn`, em `ficha-rules.ts`). */
function minorOn(birth: string, checkIn: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(birth)) return false;
  return checkIn < `${String(Number(birth.slice(0, 4)) + 18).padStart(4, '0')}${birth.slice(4)}`;
}

interface City {
  c: string;
  n: string;
  uf: string;
}

/** A lista de municípios do IBGE só é baixada quando a ficha abre, e uma vez por sessão. */
let citiesPromise: Promise<City[]> | null = null;
function loadCities(): Promise<City[]> {
  citiesPromise ??= fetch('/data/ibge-municipios.json')
    .then((res) => {
      if (!res.ok) throw new Error('lista de cidades indisponível');
      return res.json() as Promise<City[]>;
    })
    .catch((error: unknown) => {
      citiesPromise = null;
      throw error;
    });
  return citiesPromise;
}

function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();
}

/** Busca de cidade por nome na lista local do IBGE; grava código, nome e UF em campos ocultos. */
function CityField({
  initial,
  error,
}: {
  initial: { code: string; name: string; state: string };
  error?: string;
}) {
  const [cities, setCities] = useState<City[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState(
    initial.name ? `${initial.name}${initial.state ? ` (${initial.state})` : ''}` : '',
  );
  const [picked, setPicked] = useState<City | null>(
    initial.code ? { c: initial.code, n: initial.name, uf: initial.state } : null,
  );

  useEffect(() => {
    let alive = true;
    loadCities().then(
      (list) => alive && setCities(list),
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
    };
  }, []);

  const term = fold(query.replace(/\s*\([A-Z]{2}\)\s*$/, ''));
  const showResults = !picked && term.length >= 2 && cities !== null;
  const results = showResults
    ? cities
        .filter((c) => fold(c.n).startsWith(term))
        .concat(cities.filter((c) => !fold(c.n).startsWith(term) && fold(c.n).includes(term)))
        .slice(0, 8)
    : [];

  return (
    <div className="flex flex-col gap-2">
      <TextField
        label="Cidade"
        name="cityQuery"
        autoComplete="off"
        value={query}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setPicked(null);
        }}
        description={
          failed
            ? 'Não deu para carregar a lista de cidades. Recarregue a página e tente de novo.'
            : 'Digite o nome e escolha na lista.'
        }
        error={error}
      />
      <input type="hidden" name="cityCode" value={picked?.c ?? ''} />
      <input type="hidden" name="cityName" value={picked?.n ?? ''} />
      <input type="hidden" name="state" value={picked?.uf ?? ''} />
      {showResults ? (
        <div aria-live="polite">
          {results.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhuma cidade com esse nome.</p>
          ) : (
            <ul className="flex flex-col rounded-lg border border-border bg-card">
              {results.map((c) => (
                <li key={c.c}>
                  <button
                    type="button"
                    className="flex min-h-11 w-full items-center px-3 text-left text-sm hover:bg-muted focus-visible:bg-muted"
                    onClick={() => {
                      setPicked(c);
                      setQuery(`${c.n} (${c.uf})`);
                    }}
                  >
                    {c.n} <span className="ml-1 text-muted-foreground">({c.uf})</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

function Group({ legend, children }: { legend: string; children: ReactNode }) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-4">
      <legend className="mb-1 text-base font-semibold">{legend}</legend>
      {children}
    </fieldset>
  );
}

/** "Já cadastrado: ***.982.247-**. Deixe em branco para manter." */
function keepHint(masked: string | null): string | undefined {
  return masked ? `Já cadastrado (${masked}). Deixe em branco para manter.` : undefined;
}

function GuestFichaForm({
  tenantSlug,
  view,
  countries,
  onDone,
}: {
  tenantSlug: string;
  view: FichaView;
  countries: readonly DomainOption[];
  onDone: () => void;
}) {
  const v = view.values;
  const { pending, fieldErrors, formAlert, formProps } = useActionForm(
    saveFichaAction.bind(null, tenantSlug),
    { fields: FIELDS, onSuccess: onDone },
  );
  const [nationality, setNationality] = useState(v.nationalityType);
  const [residence, setResidence] = useState(v.residenceCountry);
  const [birth, setBirth] = useState(v.birthDate);
  const minor = minorOn(birth, view.checkIn) || view.documents.guardianDocument !== null;
  const countryOptions = options(countries);

  return (
    <form {...formProps} aria-label="Ficha do hóspede" className="flex flex-col gap-8">
      {formAlert ? <FormAlert>{formAlert}</FormAlert> : null}
      <input type="hidden" name="reservationId" value={view.reservationId} />

      <Group legend="Quem é">
        <TextField
          label="Nome completo"
          name="name"
          defaultValue={v.name}
          maxLength={120}
          autoComplete="off"
          required
          error={fieldErrors.name}
        />
        <TextField
          label="Nome social (opcional)"
          name="socialName"
          defaultValue={v.socialName}
          maxLength={120}
          autoComplete="off"
          error={fieldErrors.socialName}
        />
        <TextField
          label="Data de nascimento"
          name="birthDate"
          type="date"
          value={birth}
          onChange={(event) => setBirth(event.currentTarget.value)}
          error={fieldErrors.birthDate}
        />
        <SelectField
          label="Gênero"
          name="gender"
          defaultValue={v.gender}
          options={options(GENDERS)}
          error={fieldErrors.gender}
        />
        <SelectField
          label="Nacionalidade"
          name="nationalityType"
          value={nationality}
          onChange={(event) => setNationality(event.currentTarget.value)}
          options={options(NATIONALITY_TYPES)}
          error={fieldErrors.nationalityType}
        />
        {nationality === 'ESTRANGEIRO' ? (
          <SelectField
            label="País da nacionalidade"
            name="nationalityCountry"
            defaultValue={v.nationalityCountry}
            options={countryOptions}
            error={fieldErrors.nationalityCountry}
          />
        ) : (
          <input
            type="hidden"
            name="nationalityCountry"
            value={nationality === 'BRASILEIRO' ? 'BR' : ''}
          />
        )}
      </Group>

      <Group legend="Documentos">
        <TextField
          label={nationality === 'BRASILEIRO' ? 'CPF' : 'CPF (se tiver)'}
          name="cpf"
          inputMode="numeric"
          autoComplete="off"
          placeholder="000.000.000-00"
          description={keepHint(view.documents.cpf)}
          error={fieldErrors.cpf}
        />
        <SelectField
          label={nationality === 'BRASILEIRO' ? 'Outro documento (opcional)' : 'Documento'}
          name="documentType"
          defaultValue={v.documentType}
          options={options(DOCUMENT_TYPES)}
          error={fieldErrors.documentType}
        />
        <TextField
          label="Número do documento"
          name="documentNumber"
          maxLength={40}
          autoComplete="off"
          description={keepHint(view.documents.documentNumber)}
          error={fieldErrors.documentNumber}
        />
        {minor ? (
          <TextField
            label="Documento do responsável"
            name="guardianDocument"
            maxLength={40}
            autoComplete="off"
            description={
              keepHint(view.documents.guardianDocument) ??
              'Menor de 18 anos: documento de quem responde por ele na hospedagem.'
            }
            error={fieldErrors.guardianDocument}
          />
        ) : null}
      </Group>

      <Group legend="Contato">
        <TextField
          label="WhatsApp ou telefone"
          name="phone"
          type="tel"
          inputMode="tel"
          autoComplete="off"
          defaultValue={v.phone ? formatPhone(v.phone) : ''}
          placeholder="(11) 98765-4321"
          description="Telefone ou e-mail: pelo menos um."
          error={fieldErrors.phone}
        />
        <TextField
          label="E-mail"
          name="email"
          type="email"
          autoComplete="off"
          defaultValue={v.email}
          maxLength={254}
          error={fieldErrors.email}
        />
      </Group>

      <Group legend="Onde mora">
        <SelectField
          label="País de residência"
          name="residenceCountry"
          value={residence}
          onChange={(event) => setResidence(event.currentTarget.value)}
          options={countryOptions}
          error={fieldErrors.residenceCountry}
        />
        {residence === 'BR' ? (
          <>
            <TextField
              label="CEP"
              name="zipCode"
              inputMode="numeric"
              autoComplete="off"
              defaultValue={v.zipCode ? `${v.zipCode.slice(0, 5)}-${v.zipCode.slice(5)}` : ''}
              placeholder="00000-000"
              error={fieldErrors.zipCode}
            />
            <TextField
              label="Rua"
              name="street"
              defaultValue={v.street}
              maxLength={120}
              autoComplete="off"
              error={fieldErrors.street}
            />
            <div className="grid grid-cols-2 gap-4">
              <TextField
                label="Número"
                name="number"
                defaultValue={v.number}
                maxLength={20}
                autoComplete="off"
                error={fieldErrors.number}
              />
              <TextField
                label="Complemento"
                name="complement"
                defaultValue={v.complement}
                maxLength={60}
                autoComplete="off"
                error={fieldErrors.complement}
              />
            </div>
            <TextField
              label="Bairro"
              name="district"
              defaultValue={v.district}
              maxLength={80}
              autoComplete="off"
              error={fieldErrors.district}
            />
            <CityField
              initial={{ code: v.cityCode, name: v.cityName, state: v.state }}
              error={fieldErrors.cityCode}
            />
          </>
        ) : null}
      </Group>

      <Group legend="A viagem">
        <SelectField
          label="Motivo da viagem"
          name="travelReason"
          defaultValue={v.travelReason}
          options={options(TRAVEL_REASONS)}
          error={fieldErrors.travelReason}
        />
        <SelectField
          label="Meio de transporte"
          name="transportMode"
          defaultValue={v.transportMode}
          options={options(TRANSPORT_MODES)}
          error={fieldErrors.transportMode}
        />
      </Group>

      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Voltar
        </Button>
        <SubmitButton pending={pending} pendingLabel="Salvando...">
          Salvar ficha
        </SubmitButton>
      </div>
    </form>
  );
}

/**
 * Ficha do hóspede (formato FNRH) na seção "Hóspede" da reserva: diz se está completa ou o que
 * falta, e abre o formulário. Ficha incompleta só avisa; nada é bloqueado por ela.
 */
export function GuestFicha({
  tenantSlug,
  view,
  countries,
}: {
  tenantSlug: string;
  view: FichaView;
  countries: readonly DomainOption[];
}) {
  const [surface, setSurface] = useState<Surface | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => setSurface(null);
  const { complete, missing } = view.status;

  return (
    <div className="flex flex-col gap-3">
      {complete ? (
        <p
          data-field="ficha-status"
          className="flex items-center gap-2 text-sm font-medium text-foreground"
        >
          <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-primary" />
          Ficha completa
        </p>
      ) : (
        <div
          data-field="ficha-status"
          className="flex items-start gap-2 rounded-lg border border-warning bg-warning-soft px-3.5 py-3 text-sm"
        >
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <div className="flex flex-col gap-1">
            <p className="font-medium">{fichaIncompleteText(missing.length)}</p>
            <p className="text-muted-foreground">{missing.join(', ')}.</p>
          </div>
        </div>
      )}
      {view.anonymized ? (
        <p className="text-sm text-muted-foreground">
          Os dados deste hóspede foram anonimizados e a ficha não pode mais ser editada.
        </p>
      ) : (
        <Button
          ref={button}
          type="button"
          variant="outline"
          className="w-fit"
          onClick={() => setSurface(surfaceForViewport())}
        >
          <ClipboardList aria-hidden="true" />
          {complete ? 'Editar ficha' : 'Preencher ficha'}
        </Button>
      )}
      {surface ? (
        <Overlay
          surface={surface}
          title="Ficha do hóspede"
          description="Os dados que a FNRH pede. Dá para salvar incompleta e terminar depois."
          onClose={close}
          returnFocus={() => {
            if (button.current?.isConnected) button.current.focus();
          }}
        >
          <GuestFichaForm
            tenantSlug={tenantSlug}
            view={view}
            countries={countries}
            onDone={close}
          />
        </Overlay>
      ) : null}
    </div>
  );
}
