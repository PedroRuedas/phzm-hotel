'use client';

import { type ReactNode, useEffect, useState } from 'react';

import { SelectField } from '@/components/form/select-field';
import { TextField } from '@/components/form/text-field';
import type { LocalDate } from '@/lib/dates';
import { formatPhone } from '@/lib/phone';
import {
  activeOptions,
  documentTypeOptions,
  type DomainOption,
  type FnrhDomains,
} from '@/modules/guests/fnrh-domains';
import type { GuestFichaView } from '@/modules/guests/ficha';
import { isMinorOn, STALE_OPTION } from '@/modules/guests/ficha-rules';

/*
 * Os campos da ficha do hóspede (formato FNRH), iguais para a recepção (folha na reserva) e
 * para o hóspede (pré-check-in pelo link). Só o formulário em volta muda. Código de cliente:
 * de `ficha.ts` só entram tipos. As opções oficiais (`domains`) chegam por props do servidor.
 */

/** Nomes dos campos que mostram o próprio erro. */
export const FICHA_FORM_FIELDS = [
  'name',
  'socialName',
  'phone',
  'email',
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

export type FichaValues = GuestFichaView['values'];
export type FichaDocuments = GuestFichaView['documents'];

export const EMPTY_FICHA_DOCUMENTS: FichaDocuments = {
  cpf: null,
  documentNumber: null,
  guardianDocument: null,
};

/** Opções ativas de um domínio com a primeira linha vazia ("Escolha"). */
function options(
  list: readonly DomainOption[],
  empty = 'Escolha',
): { value: string; label: string }[] {
  return [
    { value: '', label: empty },
    ...activeOptions(list).map((o) => ({ value: o.code, label: o.label })),
  ];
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
  prefix,
}: {
  initial: { code: string; name: string; state: string };
  error?: string;
  prefix: string;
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
        name={`${prefix}cityQuery`}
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
      <input type="hidden" name={`${prefix}cityCode`} value={picked?.c ?? ''} />
      <input type="hidden" name={`${prefix}cityName`} value={picked?.n ?? ''} />
      <input type="hidden" name={`${prefix}state`} value={picked?.uf ?? ''} />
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

/**
 * Os grupos de campos da ficha. `self`: quem preenche é o próprio hóspede (textos na segunda
 * pessoa e preenchimento automático do navegador ligado). `prefix` vai na frente do nome de
 * cada campo (`g1.` → `g1.name`) e das chaves de `fieldErrors`, para várias fichas num
 * formulário só (o pré-check-in com acompanhantes; o balcão usa sem prefixo).
 */
export function FichaFields({
  values: v,
  documents,
  checkIn,
  countries,
  domains,
  stale = [],
  fieldErrors,
  self = false,
  prefix = '',
  trip = true,
  guardianDescription,
  onMinorChange,
}: {
  values: FichaValues;
  documents: FichaDocuments;
  checkIn: string;
  countries: readonly DomainOption[];
  domains: FnrhDomains;
  /** Campos cujo código gravado o governo não aceita mais (o select aparece vazio). */
  stale?: readonly string[];
  fieldErrors: Record<string, string>;
  self?: boolean;
  /** Prefixo dos nomes dos campos e das chaves de erro (ex.: `g1.`). */
  prefix?: string;
  /** Mostra "A viagem" (motivo e transporte). Acompanhante do link usa a resposta do principal. */
  trip?: boolean;
  /** Ajuda do "Documento do responsável", no lugar da padrão. */
  guardianDescription?: string;
  /** Avisa quando a pessoa passa a ser (ou deixa de ser) menor na data de entrada. */
  onMinorChange?: (minor: boolean) => void;
}) {
  const [nationality, setNationality] = useState(v.nationalityCountry);
  const brazilian = nationality === 'BR';
  const n = (field: string) => `${prefix}${field}`;
  const err = (field: string): string | undefined => fieldErrors[n(field)];
  /** O erro do envio; sem ele, a dica do código que deixou de valer. */
  const errorOf = (field: string) =>
    err(field) ?? (stale.includes(field) ? STALE_OPTION : undefined);
  const [residence, setResidence] = useState(v.residenceCountry);
  const [birth, setBirth] = useState(v.birthDate);
  // Data ainda incompleta não decide nada; completa, a regra é a mesma do serviço.
  const minor =
    (/^\d{4}-\d{2}-\d{2}$/.test(birth) && isMinorOn(birth, checkIn as LocalDate)) ||
    documents.guardianDocument !== null;
  useEffect(() => {
    onMinorChange?.(minor);
  }, [minor, onMinorChange]);
  const countryOptions = options(countries);
  const auto = (token: string) => (self ? token : 'off');

  return (
    <>
      <Group legend={self ? 'Quem é você' : 'Quem é'}>
        <TextField
          label="Nome completo"
          name={n('name')}
          defaultValue={v.name}
          maxLength={120}
          autoComplete={auto('name')}
          required
          error={err('name')}
        />
        <TextField
          label="Nome social (opcional)"
          name={n('socialName')}
          defaultValue={v.socialName}
          maxLength={120}
          autoComplete="off"
          error={err('socialName')}
        />
        <TextField
          label="Data de nascimento"
          name={n('birthDate')}
          type="date"
          value={birth}
          autoComplete={auto('bday')}
          onChange={(event) => setBirth(event.currentTarget.value)}
          error={err('birthDate')}
        />
        <SelectField
          label="Gênero"
          name={n('gender')}
          defaultValue={v.gender}
          options={options(domains['pessoas/generos'])}
          error={errorOf('gender')}
        />
        <SelectField
          label="Nacionalidade"
          name={n('nationalityCountry')}
          value={nationality}
          onChange={(event) => setNationality(event.currentTarget.value)}
          options={countryOptions}
          description="O país do passaporte ou da identidade."
          error={err('nationalityCountry')}
        />
      </Group>

      <Group legend="Documentos">
        <TextField
          label={brazilian ? 'CPF' : 'CPF (se tiver)'}
          name={n('cpf')}
          inputMode="numeric"
          autoComplete="off"
          placeholder="000.000.000-00"
          description={keepHint(documents.cpf)}
          error={err('cpf')}
        />
        <SelectField
          label={brazilian ? 'Outro documento (opcional)' : 'Documento'}
          name={n('documentType')}
          defaultValue={v.documentType}
          options={options(documentTypeOptions(domains))}
          description={brazilian ? undefined : 'Para o governo, informe CPF ou passaporte.'}
          error={errorOf('documentType')}
        />
        <TextField
          label="Número do documento"
          name={n('documentNumber')}
          maxLength={40}
          autoComplete="off"
          description={keepHint(documents.documentNumber)}
          error={err('documentNumber')}
        />
        {minor ? (
          <TextField
            label="Documento do responsável"
            name={n('guardianDocument')}
            maxLength={40}
            autoComplete="off"
            description={
              keepHint(documents.guardianDocument) ??
              guardianDescription ??
              'Menor de 18 anos: documento de quem responde por ele na hospedagem.'
            }
            error={err('guardianDocument')}
          />
        ) : null}
      </Group>

      <Group legend="Contato">
        <TextField
          label="WhatsApp ou telefone"
          name={n('phone')}
          type="tel"
          inputMode="tel"
          autoComplete={auto('tel')}
          defaultValue={v.phone ? formatPhone(v.phone) : ''}
          placeholder="(11) 98765-4321"
          description="Telefone ou e-mail: pelo menos um."
          error={err('phone')}
        />
        <TextField
          label="E-mail"
          name={n('email')}
          type="email"
          autoComplete={auto('email')}
          defaultValue={v.email}
          maxLength={254}
          error={err('email')}
        />
      </Group>

      <Group legend={self ? 'Onde você mora' : 'Onde mora'}>
        <SelectField
          label="País de residência"
          name={n('residenceCountry')}
          value={residence}
          onChange={(event) => setResidence(event.currentTarget.value)}
          options={countryOptions}
          error={err('residenceCountry')}
        />
        {residence === 'BR' ? (
          <>
            <TextField
              label="CEP"
              name={n('zipCode')}
              inputMode="numeric"
              autoComplete={auto('postal-code')}
              defaultValue={v.zipCode ? `${v.zipCode.slice(0, 5)}-${v.zipCode.slice(5)}` : ''}
              placeholder="00000-000"
              error={err('zipCode')}
            />
            <TextField
              label="Rua"
              name={n('street')}
              defaultValue={v.street}
              maxLength={120}
              autoComplete={auto('address-line1')}
              error={err('street')}
            />
            <div className="grid grid-cols-2 gap-4">
              <TextField
                label="Número"
                name={n('number')}
                defaultValue={v.number}
                maxLength={20}
                autoComplete="off"
                error={err('number')}
              />
              <TextField
                label="Complemento"
                name={n('complement')}
                defaultValue={v.complement}
                maxLength={60}
                autoComplete={auto('address-line2')}
                error={err('complement')}
              />
            </div>
            <TextField
              label="Bairro"
              name={n('district')}
              defaultValue={v.district}
              maxLength={80}
              autoComplete="off"
              error={err('district')}
            />
            <CityField
              initial={{ code: v.cityCode, name: v.cityName, state: v.state }}
              error={err('cityCode')}
              prefix={prefix}
            />
          </>
        ) : null}
      </Group>

      {trip ? (
        <Group legend="A viagem">
          <SelectField
            label="Motivo da viagem"
            name={n('travelReason')}
            defaultValue={v.travelReason}
            options={options(domains['fnrh/motivos_viagem'])}
            error={errorOf('travelReason')}
          />
          <SelectField
            label="Meio de transporte"
            name={n('transportMode')}
            defaultValue={v.transportMode}
            options={options(domains['fnrh/meios_transporte'])}
            error={errorOf('transportMode')}
          />
        </Group>
      ) : null}
    </>
  );
}
