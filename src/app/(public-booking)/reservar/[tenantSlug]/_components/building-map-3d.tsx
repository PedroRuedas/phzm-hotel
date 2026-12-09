'use client';

import { Check, CheckCircle2, CircleX, Gem, Layers } from 'lucide-react';
import dynamic from 'next/dynamic';
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import type { FloorDefinition, RoomPosition } from '@/brands/floor-plan';
import { Button } from '@/components/ui/button';
import { formatBRL } from '@/lib/money';
import type { PublicRoom, PublicRoomCategory } from '@/modules/public-hotel/public-hotel';
import type { PublicStay } from '@/modules/public-hotel/stay';

import { stayDate } from '../_lib/format';
import { roomIdsInCart } from '../_lib/room-choice';

import styles from './building-map-3d.module.css';
import { RoomDetailPanel, roomStatus, type LocatedRoom } from './room-detail-panel';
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

  function renderRoom(position: RoomPosition) {
    const entry = visibleRooms.get(position.number);
    if (!entry) return null;
    const { room, category, floor, wing } = entry;
    const pressed = selection === room.number || inCart.has(room.roomId);
    const available = room.available && room.perNight !== null;
    const StatusIcon = available ? CheckCircle2 : CircleX;
    const price =
      room.perNight === null
        ? 'sem tarifa para esta ocupação'
        : `${formatBRL(room.perNight)} por diária`;
    return (
      <button
        key={room.number}
        ref={(element) => {
          if (element) roomButtons.current.set(room.number, element);
          else roomButtons.current.delete(room.number);
        }}
        type="button"
        className={styles.room}
        data-state={available ? 'free' : 'busy'}
        data-selected={pressed || undefined}
        data-opposite={position.side === 'opposite' || undefined}
        aria-pressed={pressed}
        aria-label={`Apartamento ${room.number}, ${floor}, ${wing}, ${category.name}, ${roomStatus(room)}, ${price}${position.note ? `, ${position.note}` : ''}`}
        onClick={(event) => {
          trigger.current = event.currentTarget;
          setSelection(room.number);
        }}
      >
        <span className={styles.roomFace}>
          <span>{room.number}</span>
          <span className={styles.roomIcons}>
            <StatusIcon aria-hidden="true" />
            {pressed && <Check aria-hidden="true" />}
            {category.premium && <Gem aria-hidden="true" />}
          </span>
        </span>
      </button>
    );
  }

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
      <div className="mb-5 grid gap-2">
        <h2
          id="mapa-3d-titulo"
          className="flex items-center gap-3 font-heading text-3xl font-semibold tracking-tight sm:text-4xl"
        >
          <Layers aria-hidden="true" className="size-7 text-primary" /> Mapa dos apartamentos
        </h2>
        <p className="text-sm text-muted-foreground">
          Disponibilidade de {stayDate(stay.checkIn)} a {stayDate(stay.checkOut)}. Selecione um
          apartamento para ver os detalhes.
        </p>
      </div>
      <div className="rounded-2xl border border-border bg-card p-3 sm:p-5">
        <div className="mb-4 flex flex-wrap items-end gap-x-4 gap-y-3">
          <label className="grid gap-1.5 text-sm font-medium">
            Andar
            <select
              className="h-11 rounded-lg border border-input bg-background px-3"
              aria-label="Andar"
              value={activeFloor ?? ''}
              onChange={(event) => {
                setFloor(event.target.value);
                setSelection(undefined);
              }}
            >
              <option value="">{floors.length > 2 ? 'Todos' : 'Ambos'}</option>
              {floors.map((floor) => (
                <option key={floor.id} value={floor.id}>
                  {floor.label}
                </option>
              ))}
            </select>
          </label>
          <label className="grid min-w-0 gap-1.5 text-sm font-medium">
            Categoria
            <select
              className="h-11 max-w-full rounded-lg border border-input bg-background px-3"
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
          <div role="group" aria-label="Modo de visualização" className="flex flex-wrap gap-1">
            <Button
              className="h-11"
              variant={is3d ? 'default' : 'outline'}
              aria-pressed={is3d}
              disabled={reduced || webglUnavailable}
              onClick={() => setMode('3d')}
            >
              3D
            </Button>
            <Button
              className="h-11"
              variant={!is3d ? 'default' : 'outline'}
              aria-pressed={!is3d}
              ref={modeButton}
              onClick={() => setMode('2d')}
            >
              Planta 2D
            </Button>
          </div>
        </div>
        {webglUnavailable && (
          <p role="status" className="mb-4 text-sm text-muted-foreground">
            Maquete 3D indisponível neste navegador. A planta 2D está ativa.
          </p>
        )}
        <ul aria-label="Legenda do mapa" className="mb-4 flex flex-wrap gap-x-5 gap-y-2 text-sm">
          {LEGEND.filter(
            ({ style }) => style !== 'premium' || categories.some(({ premium }) => premium),
          ).map(({ Icon, label, style }) => (
            <li key={label} className="flex items-center gap-2">
              <span className={styles.key} data-state={style}>
                <Icon aria-hidden="true" className="size-4" />
              </span>
              {label}
            </li>
          ))}
        </ul>

        <div
          className={`grid gap-4 ${selected ? 'lg:grid-cols-[minmax(0,1fr)_18rem]' : 'lg:grid-cols-[minmax(0,1fr)_15rem]'}`}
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
            <div className={styles.scene}>
              {locatedRooms.length === 0 && (
                <p className="p-6 text-sm text-muted-foreground">
                  Nenhum apartamento para estes filtros.
                </p>
              )}
              {visibleFloors.map((floor) => {
                if (!locatedRooms.some((entry) => entry.floorId === floor.id)) return null;
                return (
                  <section key={floor.id} className={styles.floor} aria-label={floor.label}>
                    <h3 className="font-heading text-xl font-semibold">{floor.label}</h3>
                    <div className={styles.stage}>
                      <div className={styles.platform}>
                        {floor.wings.map((wing) => {
                          const sectionRooms = wing.rooms.filter(({ number }) =>
                            visibleRooms.has(number),
                          );
                          const regular = sectionRooms.filter(({ side }) => side !== 'opposite');
                          const opposite = sectionRooms.filter(({ side }) => side === 'opposite');
                          if (!sectionRooms.length) return null;
                          return (
                            <div key={wing.id} className={styles.wing}>
                              <h4 className="text-xs font-semibold">{wing.label}</h4>
                              <div className={styles.cells}>{regular.map(renderRoom)}</div>
                              <div className={styles.corridor}>
                                <span>Corredor</span>
                                {wing ===
                                  floor.wings.find((item) =>
                                    item.rooms.some(({ number }) => visibleRooms.has(number)),
                                  ) &&
                                  floor.landmark && <span>{floor.landmark}</span>}
                              </div>
                              {opposite.length > 0 && (
                                <div className={styles.cells}>{opposite.map(renderRoom)}</div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </section>
                );
              })}
            </div>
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
    </section>
  );
}
