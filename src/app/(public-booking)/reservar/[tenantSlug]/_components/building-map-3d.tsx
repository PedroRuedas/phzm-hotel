'use client';

import { Check, CheckCircle2, CircleX, Gem } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import type { FloorDefinition } from '@/brands/floor-plan';
import { Button } from '@/components/ui/button';
import type { PublicRoom, PublicRoomCategory } from '@/modules/public-hotel/public-hotel';
import type { PublicStay } from '@/modules/public-hotel/stay';

import { stayDate } from '../_lib/format';
import { roomIdsInCart } from '../_lib/room-choice';

import styles from './building-map-3d.module.css';
import { FloorPlan2D } from './floor-plan-2d';
import { RoomDetailPanel, type LocatedRoom } from './room-detail-panel';
import { useRoomChoice } from './room-choice-context';

const BuildingScene3D = dynamic(
  () => import('./building-scene-3d').then((module) => module.BuildingScene3D),
  {
    ssr: false,
    loading: () => (
      <div
        role="status"
        className="grid h-[460px] place-items-center rounded-xl border border-border bg-muted text-sm text-muted-foreground sm:h-[560px] lg:h-[620px]"
      >
        Carregando maquete 3D…
      </div>
    ),
  },
);

const LEGEND = [
  { Icon: CheckCircle2, label: 'Disponível', style: 'free' },
  { Icon: CircleX, label: 'Indisponível', style: 'busy' },
  { Icon: Check, label: 'Selecionado', style: 'selected' },
  { Icon: Gem, label: 'Luxo', style: 'premium' },
] as const;

function useMedia(query: string, serverValue: boolean) {
  const subscribe = useCallback(
    (callback: () => void) => {
      const media = window.matchMedia(query);
      media.addEventListener('change', callback);
      return () => media.removeEventListener('change', callback);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => serverValue,
  );
}

export function BuildingMap3D({
  floors,
  rooms,
  categories,
  stay,
}: {
  floors: readonly FloorDefinition[];
  rooms: PublicRoom[];
  categories: PublicRoomCategory[];
  stay: PublicStay;
}) {
  const desktop = useMedia('(min-width: 64rem)', true);
  const reduced = useMedia('(prefers-reduced-motion: reduce)', true);
  const [floorChoice, setFloor] = useState<string | null>(null);
  const [categoryChoice, setCategory] = useState<string | null>(null);
  const [mode, setMode] = useState<'3d' | '2d'>('3d');
  const [webglUnavailable, setWebglUnavailable] = useState(false);
  const [selection, setSelection] = useState<string>();
  const booking = useRoomChoice();
  // Recusa da última escolha, presa ao apartamento e às datas em que aconteceu.
  const [notice, setNotice] = useState<{ key: string; message: string }>();
  const inCart = roomIdsInCart(booking?.cart ?? [], stay);
  const trigger = useRef<HTMLButtonElement | null>(null);
  // A planta passou o foco ao carrinho ou à busca: fechar a gaveta não o devolve ao quarto.
  const keepFocus = useRef(false);
  const roomButtons = useRef(new Map<string, HTMLButtonElement>());
  const modeButton = useRef<HTMLButtonElement>(null);
  const activeFloor = floorChoice ?? (desktop ? null : (floors[0]?.id ?? null));
  const is3d = !reduced && !webglUnavailable && mode === '3d';
  const visibleFloors = floors.filter(({ id }) => !activeFloor || activeFloor === id);
  const sceneRooms = useMemo<LocatedRoom[]>(() => {
    const roomByNumber = new Map(rooms.map((room) => [room.number, room]));
    const categoryByName = new Map(categories.map((category) => [category.name, category]));
    return floors.flatMap((floor) =>
      floor.wings.flatMap((wing) =>
        wing.rooms.flatMap(({ number, note }) => {
          const room = roomByNumber.get(number);
          const category = room && categoryByName.get(room.category);
          return room && category
            ? [{ room, category, floor: floor.label, floorId: floor.id, wing: wing.label, note }]
            : [];
        }),
      ),
    );
  }, [floors, rooms, categories]);
  const locatedRooms = sceneRooms.filter(
    ({ floorId, room }) =>
      (!activeFloor || floorId === activeFloor) &&
      (categoryChoice === null || room.category === categoryChoice),
  );
  const fallBackToPlan = useCallback(() => {
    setWebglUnavailable(true);
  }, []);
  const visibleRooms = new Map(locatedRooms.map((entry) => [entry.room.number, entry]));
  const selected = selection === undefined ? undefined : visibleRooms.get(selection);
  const onFloor = selected
    ? locatedRooms.filter((entry) => entry.floorId === selected.floorId)
    : [];
  const selectedIndex = selected ? onFloor.indexOf(selected) : -1;
  const next = [...onFloor.slice(selectedIndex + 1), ...onFloor.slice(0, selectedIndex)].find(
    ({ room }) => room.available && room.perNight !== null,
  );

  const sheet = !(desktop || is3d);
  const noticeKey = selected && `${selected.room.roomId}/${stay.checkIn}/${stay.checkOut}`;
  // A gaveta do celular prende o foco: fecha para o carrinho (ou a busca) recebê-lo.
  function closeSheetKeepingFocus() {
    if (!sheet) return;
    keepFocus.current = true;
    setSelection(undefined);
  }
  function choose() {
    if (!selected || !booking) return;
    const outcome = booking.chooseRoom(
      { roomId: selected.room.roomId, roomTypeId: selected.category.roomTypeId },
      stay,
    );
    setNotice(outcome.ok ? undefined : { key: noticeKey!, message: outcome.message });
    if (outcome.ok || outcome.reason === 'no-search') closeSheetKeepingFocus();
  }

  return (
    <section id="mapa-3d" aria-labelledby="mapa-3d-titulo" className="scroll-mt-24">
      <div className="mb-5 grid gap-2 sm:mb-6">
        <h2
          id="mapa-3d-titulo"
          className="font-heading text-3xl leading-tight font-semibold tracking-tight sm:text-4xl"
        >
          Mapa dos apartamentos
        </h2>
        <p className="text-sm leading-relaxed text-muted-foreground tabular-nums">
          Disponibilidade de {stayDate(stay.checkIn)} a {stayDate(stay.checkOut)}. Selecione um
          apartamento para ver os detalhes.
        </p>
      </div>
      <div className="rounded-2xl border border-border/80 bg-card">
        <div className="flex flex-wrap items-end gap-x-6 gap-y-3 border-b border-border/80 px-3 py-3 sm:px-5">
          <div className="grid min-w-0 flex-1 grid-cols-2 gap-3 sm:flex sm:flex-none sm:items-end sm:gap-4 sm:border-r sm:border-border/80 sm:pr-6">
            <label className="grid min-w-0 gap-1.5 text-sm font-medium">
              <span className="text-xs tracking-wider text-muted-foreground uppercase">Andar</span>
              <select
                className="h-11 min-w-0 rounded-lg border border-input bg-background px-2 text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:px-3"
                aria-label="Andar"
                value={activeFloor ?? ''}
                onChange={(event) => {
                  setFloor(event.target.value);
                  setSelection(undefined);
                }}
              >
                <option value="">{floors.length === 2 ? 'Ambos' : 'Todos'}</option>
                {floors.map((floor) => (
                  <option key={floor.id} value={floor.id}>
                    {floor.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid min-w-0 gap-1.5 text-sm font-medium">
              <span className="text-xs tracking-wider text-muted-foreground uppercase">
                Categoria
              </span>
              <select
                className="h-11 min-w-0 rounded-lg border border-input bg-background px-2 text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:px-3"
                aria-label="Categoria"
                value={categoryChoice ?? ''}
                onChange={(event) => {
                  setCategory(event.target.value || null);
                  setSelection(undefined);
                }}
              >
                <option value="">Todos</option>
                {categories.map((category) => (
                  <option key={category.name} value={category.name}>
                    {category.filterLabel}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div
            role="group"
            aria-label="Modo de visualização"
            className="flex w-full gap-1 rounded-xl border border-border/80 bg-muted p-1 sm:w-auto"
          >
            <Button
              className="h-11 flex-1 px-4 text-sm motion-reduce:transition-none sm:flex-none"
              variant={is3d ? 'default' : 'ghost'}
              aria-pressed={is3d}
              disabled={reduced || webglUnavailable}
              onClick={() => setMode('3d')}
            >
              3D
            </Button>
            <Button
              className="h-11 flex-1 px-4 text-sm motion-reduce:transition-none sm:flex-none"
              variant={!is3d ? 'default' : 'ghost'}
              aria-pressed={!is3d}
              ref={modeButton}
              onClick={() => setMode('2d')}
            >
              Planta 2D
            </Button>
          </div>
        </div>
        <div className="p-3 sm:p-5">
          {webglUnavailable && (
            <p role="status" className="mb-4 text-sm text-muted-foreground">
              Maquete 3D indisponível neste navegador. A planta 2D está ativa.
            </p>
          )}
          <ul
            aria-label="Legenda do mapa"
            className="mb-4 inline-flex max-w-full flex-wrap gap-x-3 gap-y-1.5 rounded-xl border border-border/80 bg-background px-2.5 py-1.5 text-xs font-medium"
          >
            {LEGEND.filter(
              ({ style }) => style !== 'premium' || categories.some(({ premium }) => premium),
            ).map(({ Icon, label, style }) => (
              <li key={label} className="flex items-center gap-1">
                <span className={styles.key} data-state={style}>
                  <Icon aria-hidden="true" className="size-3.5" />
                </span>
                {label}
              </li>
            ))}
          </ul>

          <div
            className={`grid gap-4 ${is3d && !selected ? 'lg:grid-cols-[minmax(0,1fr)_15rem]' : 'lg:grid-cols-[minmax(0,1fr)_17rem]'}`}
          >
            {is3d ? (
              <BuildingScene3D
                floors={floors}
                rooms={sceneRooms}
                activeFloor={activeFloor}
                category={categoryChoice}
                selected={selected?.room.number}
                empty={locatedRooms.length === 0}
                onSelect={setSelection}
                onBack={() => {
                  setSelection(undefined);
                  modeButton.current?.focus();
                }}
                onFallback={fallBackToPlan}
              />
            ) : (
              <FloorPlan2D
                floors={visibleFloors}
                rooms={sceneRooms}
                visibleRooms={visibleRooms}
                selected={selected?.room.number}
                inCart={inCart}
                onSelect={(number, button) => {
                  trigger.current = button;
                  setSelection(number);
                }}
                registerRoom={(number, button) => {
                  if (button) roomButtons.current.set(number, button);
                  else roomButtons.current.delete(number);
                }}
              />
            )}
            <RoomDetailPanel
              selected={selected}
              desktop={desktop || is3d}
              stay={stay}
              inCart={selected !== undefined && inCart.has(selected.room.roomId)}
              cartFull={booking?.cartFull ?? false}
              notice={notice && notice.key === noticeKey ? notice.message : undefined}
              next={
                next
                  ? () => {
                      setSelection(next.room.number);
                      if (!is3d) {
                        trigger.current =
                          roomButtons.current.get(next.room.number) ?? trigger.current;
                        if (desktop) trigger.current?.focus();
                      }
                    }
                  : undefined
              }
              onClose={() => setSelection(undefined)}
              onChoose={booking ? choose : undefined}
              onShowCart={
                booking
                  ? () => {
                      closeSheetKeepingFocus();
                      booking.showCart();
                    }
                  : undefined
              }
              returnFocus={() => {
                if (keepFocus.current) {
                  keepFocus.current = false;
                  return;
                }
                (trigger.current?.isConnected ? trigger.current : modeButton.current)?.focus();
              }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
