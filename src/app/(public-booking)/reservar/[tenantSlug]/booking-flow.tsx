'use client';

import {
  BedDouble,
  CalendarDays,
  Check,
  Lock,
  MessageCircle,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Users,
} from 'lucide-react';
import { unstable_rethrow, useRouter } from 'next/navigation';
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useTransition,
} from 'react';

import { describePolicy } from '@/app/(app)/[tenantSlug]/reservas/_lib/policy-text';
import { policyLabel } from '@/app/(app)/[tenantSlug]/tarifas/labels';
import { CheckboxField } from '@/components/form/checkbox-field';
import { FieldErrorText } from '@/components/form/field-error-text';
import { FormAlert } from '@/components/form/form-alert';
import { SelectField } from '@/components/form/select-field';
import { SubmitButton } from '@/components/form/submit-button';
import { TextField } from '@/components/form/text-field';
import { BlockingOverlay } from '@/components/loading/blocking-overlay';
import { Button } from '@/components/ui/button';
import { addDays, type LocalDate } from '@/lib/dates';
import { formatBRL } from '@/lib/money';
import { cn } from '@/lib/utils';
import { CONSENT_VERSION } from '@/modules/booking/consent';
import type { SearchPlan, SearchResult, SearchRoomType } from '@/modules/booking/public-search';
import { MAX_PUBLIC_STAYS } from '@/modules/reservations/limits';
import { type DepositPolicy, depositFor } from '@/modules/settings/deposit';

import { RoomChoiceContext, type RoomChoiceApi } from './_components/room-choice-context';
import type { BookingField } from './_lib/errors';
import { nightsLabel, peopleLabel, stayDate, whatsappLink } from './_lib/format';
import { ADULT_OPTIONS, CHILD_OPTIONS, normalizeGuestSelection } from './_lib/guest-options';
import { chooseRoomFromSearch } from './_lib/room-choice';
import { createReservationAction, searchAction, type SearchActionResult } from './actions';
import { PixPageSkeleton, SearchResultsSkeleton } from './public-skeletons';

/** A chamada à action nem chegou ao servidor (ou a resposta não voltou). */
const OFFLINE = 'Sem conexão. Tente de novo.';

interface CartItem {
  key: string;
  roomTypeId: string;
  roomTypeName: string;
  ratePlanId: string;
  planName: string;
  roomId?: string;
  unitName?: string;
  checkIn: LocalDate;
  checkOut: LocalDate;
  adults: number;
  children: number;
  nights: number;
  total: number;
  policy: SearchPlan['policy'];
}

interface Query {
  checkIn: string;
  checkOut: string;
  adults: string;
  children: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function initialQuery(
  today: LocalDate,
  initial: Partial<Record<keyof Query, string | undefined>>,
): Query {
  const checkIn = initial.checkIn && DATE.test(initial.checkIn) ? initial.checkIn : '';
  const checkOut = initial.checkOut && DATE.test(initial.checkOut) ? initial.checkOut : '';
  return {
    checkIn: checkIn && checkIn >= today ? checkIn : '',
    checkOut,
    ...normalizeGuestSelection(initial),
  };
}

/**
 * Fluxo do hóspede numa página só: datas e pessoas → quartos com preço → carrinho (até 5
 * quartos, cada um com as datas da busca em que entrou) → dados e consentimento → criar.
 * O preço mostrado é só vitrine: o servidor recalcula tudo ao criar. `children` (a planta do
 * hotel) enxerga o carrinho pelo `RoomChoiceContext` e escolhe apartamentos para ele.
 */
export function BookingFlow({
  tenantSlug,
  today,
  deposit,
  holdMinutes,
  whatsappContact,
  paymentMode,
  initial,
  children,
}: {
  tenantSlug: string;
  today: LocalDate;
  deposit: DepositPolicy;
  holdMinutes: number;
  whatsappContact: string | null;
  /** `MP`: o sinal sai num QR do Mercado Pago, que pede o CPF de quem paga. */
  paymentMode: 'MP' | 'MANUAL';
  initial: Partial<Record<keyof Query, string | undefined>>;
  children?: ReactNode;
}) {
  const router = useRouter();
  const [query, setQuery] = useState<Query>(() => initialQuery(today, initial));
  const [search, setSearch] = useState<SearchActionResult | null>(null);
  const [searching, startSearch] = useTransition();
  // Skeleton só se a busca passar de 150ms: busca rápida não troca a tela duas vezes.
  const showSearchSkeleton = useDelayed(searching, 150);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [justAdded, setJustAdded] = useState<string | null>(null);
  const resultsRef = useRef<HTMLHeadingElement>(null);
  const cartHeadingRef = useRef<HTMLHeadingElement>(null);
  const searchFormRef = useRef<HTMLFormElement>(null);
  // Aviso da planta quando o hóspede escolhe um apartamento antes de buscar.
  const [searchHint, setSearchHint] = useState<string | null>(null);
  const autoSearched = useRef(false);

  function runSearch(q: Query, focusResults: boolean) {
    startSearch(async () => {
      let outcome: SearchActionResult;
      try {
        outcome = await searchAction(tenantSlug, {
          checkIn: q.checkIn,
          checkOut: q.checkOut,
          adults: Number(q.adults),
          children: Number(q.children),
        });
      } catch {
        outcome = { ok: false, error: OFFLINE };
      }
      setSearch(outcome);
      if (outcome.ok) setSearchHint(null);
      if (focusResults && outcome.ok) {
        const { checkIn, checkOut, adults, children } = outcome.result;
        const dates = new URLSearchParams({
          de: checkIn,
          ate: checkOut,
          adultos: String(adults),
          criancas: String(children),
        });
        router.replace(`/reservar/${tenantSlug}?${dates}`, { scroll: false });
        requestAnimationFrame(() => resultsRef.current?.focus());
      }
    });
  }

  // Datas vindas da URL (botão "Reservar" do site do hotel): já abre com os quartos.
  useEffect(() => {
    if (autoSearched.current) return;
    autoSearched.current = true;
    if (query.checkIn && query.checkOut) runSearch(query, false);
    // Só na montagem.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function onSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    runSearch(query, true);
  }

  function setCheckIn(value: string) {
    setQuery((q) => {
      const next = { ...q, checkIn: value };
      // Saída antes da nova entrada: puxa para a noite seguinte.
      if (DATE.test(value) && (!q.checkOut || q.checkOut <= value)) {
        next.checkOut = addDays(value as LocalDate, 1);
      }
      return next;
    });
  }

  // Só usa setters: estável, para o valor do contexto da planta não mudar à toa.
  const addToCart = useCallback(function addToCart(
    type: SearchRoomType,
    plan: SearchPlan,
    result: SearchResult,
    unit?: { roomId: string; name: string },
  ) {
    const item: CartItem = {
      key: `${type.roomTypeId}:${plan.ratePlanId}:${unit?.roomId ?? ''}:${result.checkIn}:${Date.now()}`,
      roomTypeId: type.roomTypeId,
      roomTypeName: type.name,
      ratePlanId: plan.ratePlanId,
      planName: plan.name,
      ...(unit ? { roomId: unit.roomId, unitName: unit.name } : {}),
      checkIn: result.checkIn,
      checkOut: result.checkOut,
      adults: result.adults,
      children: result.children,
      nights: plan.nights,
      total: plan.total,
      policy: plan.policy,
    };
    setCart((c) => [...c, item]);
    setJustAdded(type.roomTypeId);
  }, []);

  const result = search?.ok ? search.result : null;
  const cartTotal = cart.reduce((sum, i) => sum + i.total, 0);
  const cartDeposit = depositFor(cartTotal, deposit);
  const cartFull = cart.length >= MAX_PUBLIC_STAYS;

  const showCart = useCallback(() => {
    requestAnimationFrame(() => cartHeadingRef.current?.focus());
  }, []);

  const roomChoice = useMemo<RoomChoiceApi>(
    () => ({
      cart,
      cartFull,
      showCart,
      chooseRoom(room, stay) {
        const choice = chooseRoomFromSearch({
          result,
          searching,
          stay,
          cart,
          maxStays: MAX_PUBLIC_STAYS,
          room,
        });
        if (!choice.ok) {
          if (choice.reason === 'no-search') {
            setSearchHint(choice.message);
            requestAnimationFrame(() =>
              searchFormRef.current
                ?.querySelector<HTMLInputElement>('input[name="checkIn"]')
                ?.focus(),
            );
          }
          return choice;
        }
        addToCart(choice.type, choice.plan, result!, choice.unit);
        showCart();
        return { ok: true };
      },
    }),
    [cart, cartFull, result, searching, addToCart, showCart],
  );

  return (
    <RoomChoiceContext.Provider value={roomChoice}>
      <div className="flex flex-col gap-10">
        <SearchForm
          formRef={searchFormRef}
          hint={searchHint}
          today={today}
          query={query}
          setQuery={setQuery}
          setCheckIn={setCheckIn}
          onSubmit={onSearch}
          searching={searching}
          outcome={search}
        />

        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
          <div className="flex min-w-0 flex-col gap-6">
            {showSearchSkeleton ? (
              <SearchResultsSkeleton />
            ) : result ? (
              <Results
                result={result}
                headingRef={resultsRef}
                whatsappContact={whatsappContact}
                cart={cart}
                cartFull={cartFull}
                justAdded={justAdded}
                onAdd={addToCart}
              />
            ) : (
              <Welcome />
            )}
          </div>

          <aside className="flex flex-col gap-6 lg:sticky lg:top-6">
            <Cart
              headingRef={cartHeadingRef}
              cart={cart}
              total={cartTotal}
              deposit={cartDeposit}
              holdMinutes={holdMinutes}
              onRemove={(key) => setCart((c) => c.filter((i) => i.key !== key))}
            />
            {cart.length > 0 ? (
              <GuestForm
                tenantSlug={tenantSlug}
                cart={cart}
                deposit={cartDeposit}
                holdMinutes={holdMinutes}
                paymentMode={paymentMode}
                onStale={() => {
                  if (query.checkIn && query.checkOut) runSearch(query, false);
                }}
              />
            ) : null}
          </aside>
        </div>

        {cart.length > 0 ? <MobileCartBar count={cart.length} total={cartTotal} /> : null}
      </div>
      {children}
    </RoomChoiceContext.Provider>
  );
}

/** `true` só depois de `active` ficar ligado por `ms` seguidos. */
function useDelayed(active: boolean, ms: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setElapsed(true), ms);
    return () => {
      clearTimeout(timer);
      setElapsed(false);
    };
  }, [active, ms]);
  return active && elapsed;
}

function SearchForm({
  formRef,
  hint,
  today,
  query,
  setQuery,
  setCheckIn,
  onSubmit,
  searching,
  outcome,
}: {
  formRef: React.Ref<HTMLFormElement>;
  hint: string | null;
  today: LocalDate;
  query: Query;
  setQuery: (update: (q: Query) => Query) => void;
  setCheckIn: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  searching: boolean;
  outcome: SearchActionResult | null;
}) {
  const failure = outcome && !outcome.ok ? outcome : null;
  const fieldErrors = failure?.fieldErrors ?? {};
  const hasFieldError = Boolean(fieldErrors.checkIn || fieldErrors.checkOut);
  const minCheckOut = DATE.test(query.checkIn) ? addDays(query.checkIn as LocalDate, 1) : today;

  return (
    <form
      ref={formRef}
      role="search"
      aria-label="Buscar quartos"
      onSubmit={onSubmit}
      noValidate
      className="relative z-10 -mt-6 flex flex-col gap-3 rounded-2xl border border-border/80 bg-card p-4 sm:-mt-8 sm:p-6"
    >
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1.15fr)_minmax(0,0.85fr)_minmax(0,0.85fr)_auto] lg:items-end [&_[data-slot=field-label]]:text-xs [&_[data-slot=field-label]]:tracking-wider [&_[data-slot=field-label]]:text-muted-foreground [&_[data-slot=field-label]]:uppercase">
        <TextField
          label="Entrada"
          name="checkIn"
          type="date"
          required
          min={today}
          value={query.checkIn}
          onChange={(e) => setCheckIn(e.target.value)}
          error={fieldErrors.checkIn}
          className="tabular-nums"
        />
        <TextField
          label="Saída"
          name="checkOut"
          type="date"
          required
          min={minCheckOut}
          value={query.checkOut}
          onChange={(e) => {
            const value = e.target.value;
            setQuery((q) => ({ ...q, checkOut: value }));
          }}
          error={fieldErrors.checkOut}
          className="tabular-nums"
        />
        <SelectField
          label="Adultos"
          name="adults"
          options={ADULT_OPTIONS}
          value={query.adults}
          className="tabular-nums"
          onChange={(e) => {
            const value = e.target.value;
            setQuery((q) => ({ ...q, adults: value }));
          }}
        />
        <SelectField
          label="Crianças"
          name="children"
          options={CHILD_OPTIONS}
          value={query.children}
          className="tabular-nums"
          onChange={(e) => {
            const value = e.target.value;
            setQuery((q) => ({ ...q, children: value }));
          }}
        />
        <SubmitButton
          pending={searching}
          pendingLabel="Buscando..."
          size="lg"
          className="col-span-2 w-full motion-reduce:transition-none lg:col-span-1 lg:h-11 lg:w-auto"
        >
          <Search aria-hidden="true" />
          Ver quartos
        </SubmitButton>
      </div>
      <p className="text-sm text-muted-foreground">Pessoas por quarto.</p>
      <p role="status" className="text-sm font-medium empty:hidden">
        {hint}
      </p>
      {failure && !hasFieldError ? <FormAlert>{failure.error}</FormAlert> : null}
    </form>
  );
}

function Welcome() {
  return (
    <div className="flex flex-col items-start gap-3 rounded-2xl border border-border/80 bg-card p-5 sm:p-7">
      <CalendarDays aria-hidden="true" className="size-6 text-primary" />
      <h2 className="font-heading text-2xl font-semibold tracking-tight">
        Escolha as datas da sua estadia
      </h2>
      <p className="max-w-xl text-base leading-relaxed text-pretty text-muted-foreground">
        Mostramos os quartos livres com o preço total, já com as diárias das datas escolhidas. Você
        reserva direto com o hotel e garante com um sinal por Pix.
      </p>
    </div>
  );
}

function Results({
  result,
  headingRef,
  whatsappContact,
  cart,
  cartFull,
  justAdded,
  onAdd,
}: {
  result: SearchResult;
  headingRef: React.Ref<HTMLHeadingElement>;
  whatsappContact: string | null;
  cart: CartItem[];
  cartFull: boolean;
  justAdded: string | null;
  onAdd: (
    type: SearchRoomType,
    plan: SearchPlan,
    result: SearchResult,
    unit?: { roomId: string; name: string },
  ) => void;
}) {
  const nights = result.roomTypes[0]?.plans[0]?.nights;
  return (
    <section aria-labelledby="resultados" className="flex flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h2
          id="resultados"
          ref={headingRef}
          tabIndex={-1}
          className="font-heading text-2xl font-semibold tracking-tight outline-none sm:text-3xl"
        >
          {result.roomTypes.length === 0 ? 'Nenhum quarto livre nessas datas' : 'Quartos livres'}
        </h2>
        <p className="text-sm text-muted-foreground tabular-nums">
          {stayDate(result.checkIn)} → {stayDate(result.checkOut)}
          {nights ? ` · ${nightsLabel(nights)}` : ''} ·{' '}
          {peopleLabel(result.adults, result.children)} por quarto
        </p>
      </header>
      {result.roomTypes.length === 0 ? (
        <div className="flex flex-col gap-4 rounded-2xl bg-muted px-5 py-6">
          <p className="text-base leading-relaxed text-muted-foreground">
            Tente outras datas ou menos pessoas por quarto.
            {whatsappContact ? ' Se preferir, fale com o hotel pelo WhatsApp.' : ''}
          </p>
          {whatsappContact ? (
            <Button asChild variant="outline" className="w-full sm:w-fit">
              <a
                href={whatsappLink(
                  whatsappContact,
                  `Olá! Procurei quarto de ${stayDate(result.checkIn)} a ${stayDate(result.checkOut)} pelo site e não encontrei. Vocês têm algo?`,
                )}
                target="_blank"
                rel="noreferrer"
              >
                <MessageCircle aria-hidden="true" />
                Falar com o hotel pelo WhatsApp
              </a>
            </Button>
          ) : null}
        </div>
      ) : (
        <ul className="flex flex-col gap-5">
          {result.roomTypes.map((type) => {
            const inCart = cart.filter(
              (i) =>
                i.roomTypeId === type.roomTypeId &&
                i.checkIn < result.checkOut &&
                result.checkIn < i.checkOut,
            );
            return (
              <li key={type.roomTypeId}>
                <RoomTypeCard
                  type={type}
                  result={result}
                  inCart={inCart}
                  cartFull={cartFull}
                  added={justAdded === type.roomTypeId}
                  onAdd={onAdd}
                />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function RoomTypeCard({
  type,
  result,
  inCart,
  cartFull,
  added,
  onAdd,
}: {
  type: SearchRoomType;
  result: SearchResult;
  inCart: CartItem[];
  cartFull: boolean;
  added: boolean;
  onAdd: (
    type: SearchRoomType,
    plan: SearchPlan,
    result: SearchResult,
    unit?: { roomId: string; name: string },
  ) => void;
}) {
  const titleId = useId();
  const unitId = useId();
  const taken = new Set(inCart.map((i) => i.roomId).filter(Boolean));
  const freeUnits = (type.units ?? []).filter((u) => !taken.has(u.roomId));
  const [unit, setUnit] = useState<string>('');
  const chosenUnit = freeUnits.find((u) => u.roomId === unit) ?? freeUnits[0];
  const left = type.available - inCart.length;
  const photo = type.photos[0];

  return (
    <article
      aria-labelledby={titleId}
      className="overflow-hidden rounded-2xl border border-border/80 bg-card sm:grid sm:grid-cols-[12rem_minmax(0,1fr)]"
    >
      {photo ? (
        // Fotos são URLs do próprio hotel (sem domínio fixo para o otimizador do Next).
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={photo}
          alt={`Foto do quarto ${type.name}`}
          loading="lazy"
          className="aspect-[16/10] w-full bg-muted object-cover sm:aspect-auto sm:h-full"
        />
      ) : (
        <div
          aria-hidden="true"
          className="hidden border-r border-border/80 bg-muted/65 sm:grid sm:place-items-center"
        >
          <BedDouble className="size-10 text-primary/60" />
        </div>
      )}
      <div className="flex flex-col gap-4 p-5 sm:p-6">
        <div className="flex flex-col gap-1.5">
          <h3 id={titleId} className="font-heading text-2xl font-semibold tracking-tight">
            {type.name}
          </h3>
          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <Users aria-hidden="true" className="size-4" />
              Até {type.maxOccupancy} {type.maxOccupancy === 1 ? 'pessoa' : 'pessoas'}
            </span>
            {left > 0 && left <= 2 ? (
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <TriangleAlert aria-hidden="true" className="size-4 text-warning-foreground" />
                {left === 1 ? 'Último quarto livre' : `Últimos ${left} quartos livres`}
              </span>
            ) : null}
          </p>
          {type.description ? (
            <p className="text-base leading-relaxed text-pretty text-muted-foreground">
              {type.description}
            </p>
          ) : null}
        </div>

        {type.guestPicksUnit && freeUnits.length > 0 ? (
          <div className="flex flex-col gap-2">
            <label
              htmlFor={unitId}
              className="text-xs font-medium tracking-wider text-muted-foreground uppercase"
            >
              Escolha o quarto
            </label>
            <select
              id={unitId}
              value={chosenUnit?.roomId ?? ''}
              onChange={(e) => setUnit(e.target.value)}
              className="h-11 w-full rounded-lg border border-input bg-card px-3 text-base text-foreground sm:max-w-xs dark:bg-input/30"
            >
              {freeUnits.map((u) => (
                <option key={u.roomId} value={u.roomId}>
                  {u.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <ul className="flex flex-col divide-y divide-border border-t border-border">
          {type.plans.map((plan) => {
            const blocked = plan.minStayViolated
              ? `Estadia mínima de ${plan.minStay} noites nessas datas.`
              : left <= 0 || (type.guestPicksUnit && !chosenUnit)
                ? 'Todos os quartos livres deste tipo já estão na sua reserva.'
                : cartFull
                  ? `Até ${MAX_PUBLIC_STAYS} quartos por reserva.`
                  : null;
            return (
              <li key={plan.ratePlanId} className="flex flex-col gap-3 pt-4">
                <div className="flex min-w-0 flex-col gap-1">
                  <p className="text-[0.9375rem] font-medium">{plan.name}</p>
                  <p className="inline-flex items-start gap-1.5 text-sm text-muted-foreground">
                    <ShieldCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                    {policyLabel(plan.policy)}
                  </p>
                </div>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
                  <p className="flex items-baseline gap-2 whitespace-nowrap sm:flex-col sm:gap-0">
                    <span className="text-2xl font-semibold tracking-tight tabular-nums">
                      {formatBRL(plan.total)}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      total, {nightsLabel(plan.nights)}
                    </span>
                  </p>
                  {blocked ? (
                    <p className="text-sm text-muted-foreground sm:max-w-56 sm:text-right">
                      {blocked}
                    </p>
                  ) : (
                    <Button
                      type="button"
                      variant={added ? 'outline' : 'default'}
                      onClick={() =>
                        onAdd(type, plan, result, type.guestPicksUnit ? chosenUnit : undefined)
                      }
                      className="w-full shrink-0 motion-reduce:transition-none sm:w-auto"
                      aria-label={`${added ? 'Adicionar mais um' : 'Adicionar'}: ${type.name}, ${plan.name}`}
                    >
                      {added ? <Check aria-hidden="true" /> : <Plus aria-hidden="true" />}
                      {added ? 'Adicionar mais um' : 'Adicionar'}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </article>
  );
}

function Cart({
  headingRef,
  cart,
  total,
  deposit,
  holdMinutes,
  onRemove,
}: {
  headingRef: React.Ref<HTMLHeadingElement>;
  cart: CartItem[];
  total: number;
  deposit: number;
  holdMinutes: number;
  onRemove: (key: string) => void;
}) {
  return (
    <section
      id="sua-reserva"
      aria-labelledby="sua-reserva-titulo"
      className="flex flex-col gap-4 rounded-2xl border border-border/80 bg-card p-5 sm:p-6"
    >
      <h2
        id="sua-reserva-titulo"
        ref={headingRef}
        tabIndex={-1}
        className="scroll-mt-6 font-heading text-xl font-semibold tracking-tight outline-none"
      >
        Sua reserva
      </h2>
      {cart.length === 0 ? (
        <p className="text-sm leading-relaxed text-muted-foreground">
          Os quartos que você escolher aparecem aqui. Dá para juntar até {MAX_PUBLIC_STAYS} quartos
          na mesma reserva.
        </p>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-border">
            {cart.map((item) => (
              <li key={item.key} className="flex items-start gap-3 py-3 first:pt-0">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <p className="font-medium">
                    {item.roomTypeName}
                    {item.unitName ? ` · ${item.unitName}` : ''}
                  </p>
                  <p className="text-sm text-muted-foreground tabular-nums">
                    {stayDate(item.checkIn)} → {stayDate(item.checkOut)}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {peopleLabel(item.adults, item.children)} · {item.planName}
                  </p>
                  <p className="text-sm font-medium tabular-nums">{formatBRL(item.total)}</p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => onRemove(item.key)}
                  aria-label={`Remover ${item.roomTypeName}`}
                  className="-mr-2 text-muted-foreground"
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
          <dl className="flex flex-col gap-2 border-t border-border pt-4 text-sm">
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">Total da estadia</dt>
              <dd className="font-medium tabular-nums">{formatBRL(total)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="font-medium">Sinal por Pix para garantir</dt>
              <dd className="text-lg font-semibold text-primary tabular-nums">
                {formatBRL(deposit)}
              </dd>
            </div>
            {total > deposit ? (
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-muted-foreground">Restante, pago no hotel</dt>
                <dd className="tabular-nums">{formatBRL(total - deposit)}</dd>
              </div>
            ) : null}
          </dl>
          <p className="flex items-start gap-2 text-sm text-muted-foreground">
            <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            Os quartos ficam separados para você por {holdMinutes} minutos enquanto paga o sinal.
          </p>
        </>
      )}
    </section>
  );
}

function GuestForm({
  tenantSlug,
  cart,
  deposit,
  holdMinutes,
  paymentMode,
  onStale,
}: {
  tenantSlug: string;
  cart: CartItem[];
  deposit: number;
  holdMinutes: number;
  paymentMode: 'MP' | 'MANUAL';
  onStale: () => void;
}) {
  const mp = paymentMode === 'MP';
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<BookingField, string>>>({});
  const consentErrorId = useId();
  const policies = [...new Map(cart.map((i) => [JSON.stringify(i.policy), i.policy])).values()].map(
    describePolicy,
  );

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const consent = form.get('consent') === 'on';
    const whatsappOptIn = form.get('whatsappOptIn') === 'on';
    startTransition(async () => {
      let outcome: Awaited<ReturnType<typeof createReservationAction>> | undefined;
      try {
        outcome = await createReservationAction(tenantSlug, {
          guest: {
            name: text('name'),
            phone: text('phone'),
            email: text('email'),
            ...(mp ? { cpf: text('cpf') } : {}),
          },
          items: cart.map((i) => ({
            roomTypeId: i.roomTypeId,
            ratePlanId: i.ratePlanId,
            ...(i.roomId ? { roomId: i.roomId } : {}),
            checkIn: i.checkIn,
            checkOut: i.checkOut,
            adults: i.adults,
            children: i.children,
          })),
          // `literal(true)` no servidor: sem o aceite, a recusa volta no campo.
          consent: consent as true,
          whatsappOptIn,
        });
      } catch (error) {
        // O redirect para a página de pagamento é do Next: não é falha.
        unstable_rethrow(error);
        setFieldErrors({});
        setError(OFFLINE);
        return;
      }
      // Só volta quando não criou (em sucesso, o servidor redireciona).
      if (outcome) {
        setFieldErrors(outcome.fieldErrors ?? {});
        setError(outcome.error);
        if (outcome.stale) onStale();
      }
    });
  }

  const showAlert = error && Object.keys(fieldErrors).length === 0;

  return (
    <form
      id="seus-dados"
      aria-label="Seus dados"
      onSubmit={onSubmit}
      noValidate
      className="flex scroll-mt-6 flex-col gap-5 rounded-2xl border border-border/80 bg-card p-5 sm:p-6"
    >
      <div className="flex flex-col gap-1">
        <h2 className="font-heading text-xl font-semibold tracking-tight">Seus dados</h2>
        <p className="text-sm text-muted-foreground">
          Para o hotel confirmar a reserva e falar com você.
        </p>
      </div>
      {showAlert ? <FormAlert>{error}</FormAlert> : null}
      <TextField
        label="Nome completo"
        name="name"
        autoComplete="name"
        required
        maxLength={120}
        error={fieldErrors.name}
      />
      <TextField
        label="WhatsApp"
        name="phone"
        type="tel"
        inputMode="tel"
        autoComplete="tel"
        required
        placeholder="(11) 98765-4321"
        description="Com DDD."
        error={fieldErrors.phone}
      />
      <TextField
        label="E-mail"
        name="email"
        type="email"
        inputMode="email"
        autoComplete="email"
        required
        maxLength={254}
        error={fieldErrors.email}
      />
      {mp ? (
        <TextField
          label="CPF"
          name="cpf"
          inputMode="numeric"
          autoComplete="off"
          required
          maxLength={14}
          placeholder="000.000.000-00"
          description="De quem vai pagar o Pix. O Mercado Pago pede para gerar o QR."
          error={fieldErrors.cpf}
        />
      ) : null}

      <div className="flex flex-col gap-3 rounded-xl bg-muted/70 p-4 text-sm leading-relaxed">
        <div className="flex flex-col gap-1">
          <p className="font-medium">Política de cancelamento</p>
          {policies.map((p) => (
            <p key={p} className="text-muted-foreground">
              {p}
            </p>
          ))}
        </div>
        <div className="flex flex-col gap-1">
          <p className="font-medium">Privacidade</p>
          <p className="text-muted-foreground">
            Seu nome, WhatsApp e e-mail{mp ? ', e o CPF (guardado protegido),' : ''} ficam com o
            hotel e são usados só para esta reserva e para falar com você sobre ela. Você pode pedir
            ao hotel para corrigir ou apagar seus dados.
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <CheckboxField
          name="consent"
          label="Li e aceito a política de cancelamento e a de privacidade."
          aria-invalid={fieldErrors.consent ? true : undefined}
          aria-describedby={fieldErrors.consent ? consentErrorId : undefined}
          data-consent-version={CONSENT_VERSION}
        />
        {fieldErrors.consent ? (
          <FieldErrorText id={consentErrorId}>{fieldErrors.consent}</FieldErrorText>
        ) : null}
      </div>
      <CheckboxField
        name="whatsappOptIn"
        label="Quero receber avisos desta reserva pelo WhatsApp."
        description="Opcional. Para parar, é só responder PARAR."
      />

      {/* No body (a lateral `sticky` prenderia o z-50), com o resto da página inerte. */}
      {pending ? (
        <BlockingOverlay>
          <PixPageSkeleton />
        </BlockingOverlay>
      ) : null}
      <SubmitButton
        pending={pending}
        pendingLabel="Reservando..."
        size="lg"
        className="w-full motion-reduce:transition-none"
      >
        Reservar e pagar o sinal
      </SubmitButton>
      <p className="text-center text-sm text-balance text-muted-foreground">
        Na próxima tela, {mp ? 'o QR do Pix' : 'a chave Pix'} para pagar {formatBRL(deposit)}. Você
        tem {holdMinutes} minutos.
      </p>
    </form>
  );
}

/** Celular: resumo do carrinho preso ao rodapé, até o formulário aparecer na tela. */
function MobileCartBar({ count, total }: { count: number; total: number }) {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    const target = document.getElementById('seus-dados');
    if (!target) return;
    const observer = new IntersectionObserver(([entry]) => setHidden(entry!.isIntersecting));
    observer.observe(target);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      className={cn(
        'fixed inset-x-0 bottom-0 z-20 border-t border-border bg-card/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] lg:hidden',
        hidden && 'pointer-events-none translate-y-full',
      )}
      aria-hidden={hidden || undefined}
    >
      <div className="mx-auto flex max-w-5xl items-center justify-between gap-4">
        <p className="flex flex-col">
          <span className="text-sm text-muted-foreground">
            {count === 1 ? '1 quarto' : `${count} quartos`}
          </span>
          <span className="text-lg font-semibold tabular-nums">{formatBRL(total)}</span>
        </p>
        <Button asChild size="lg" tabIndex={hidden ? -1 : undefined}>
          <a href="#seus-dados">Continuar</a>
        </Button>
      </div>
    </div>
  );
}
