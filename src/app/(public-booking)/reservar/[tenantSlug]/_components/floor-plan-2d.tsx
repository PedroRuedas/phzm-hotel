import { ArrowDown, ArrowUp, Check, CircleX, DoorOpen, Gem, MoveHorizontal } from 'lucide-react';
import { useId, type CSSProperties, type ReactNode } from 'react';

import type { FloorDefinition, RoomPosition } from '@/brands/floor-plan';
import { formatBRL, formatBRLCompact } from '@/lib/money';

import { getArchitecturalLayout, STAIR_WIDTH } from './architectural-layout';
import styles from './building-map-3d.module.css';
import { roomStatus, type LocatedRoom } from './room-detail-panel';

export function FloorPlan2D({
  floors,
  rooms,
  visibleRooms,
  selected,
  inCart,
  onSelect,
  registerRoom,
}: {
  floors: readonly FloorDefinition[];
  rooms: LocatedRoom[];
  visibleRooms: ReadonlyMap<string, LocatedRoom>;
  selected: string | undefined;
  inCart: ReadonlySet<string>;
  onSelect: (number: string, button: HTMLButtonElement) => void;
  registerRoom: (number: string, button: HTMLButtonElement | null) => void;
}) {
  function renderRoom(position: RoomPosition) {
    const entry = visibleRooms.get(position.number);
    if (!entry) return <div className={styles.vacantModule} aria-hidden="true" />;
    const { room, category, floor, wing } = entry;
    const pressed = selected === room.number || inCart.has(room.roomId);
    const available = room.available && room.perNight !== null;
    const priceLabel =
      room.perNight === null
        ? 'sem tarifa para esta ocupação'
        : `${formatBRL(room.perNight)} na primeira diária`;

    return (
      <button
        ref={(element) => registerRoom(room.number, element)}
        type="button"
        className={styles.room}
        data-state={available ? 'free' : 'busy'}
        aria-pressed={pressed}
        aria-label={`Apartamento ${room.number}, ${floor}, ${wing}, ${category.name}, ${roomStatus(room)}, ${priceLabel}${position.note ? `, ${position.note}` : ''}`}
        onClick={(event) => onSelect(room.number, event.currentTarget)}
      >
        <span className={styles.roomIdentity}>
          <span className={styles.roomNumber}>{room.number}</span>
          <span className={styles.roomIcons} aria-hidden="true">
            {pressed ? (
              <Check className={styles.selectedIcon} />
            ) : available ? (
              <span className={styles.availableDot} />
            ) : (
              <CircleX />
            )}
            {category.premium && <Gem className={styles.premiumIcon} />}
          </span>
        </span>
        <span className={styles.roomPrice}>
          {room.perNight === null ? '—' : `R$ ${formatBRLCompact(room.perNight)}`}
        </span>
        {position.side === 'opposite' && <span className={styles.oppositeBadge}>Ímpar</span>}
      </button>
    );
  }

  return (
    <div className={styles.plans}>
      {visibleRooms.size === 0 && (
        <p role="status" className="rounded-xl border border-border/80 bg-background p-4 text-sm">
          Nenhum apartamento para estes filtros.
        </p>
      )}
      {floors.map((floor) => {
        const inventory = rooms.filter(({ floorId }) => floorId === floor.id);
        const available = inventory.filter(({ room }) => room.available && room.perNight !== null);
        const layout = getArchitecturalLayout(floor);

        return (
          <FloorBoard
            key={floor.id}
            label={floor.label}
            available={available.length}
            total={inventory.length}
            level={layout?.level}
          >
            {layout ? (
              <ArchitecturalDrawing label={floor.label} layout={layout} renderRoom={renderRoom} />
            ) : (
              <div className={styles.genericPlan}>
                {floor.landmark && <p className="text-sm">{floor.landmark}</p>}
                {floor.wings.map((wing) => (
                  <div key={wing.id}>
                    <h4 className={styles.wingLabel}>{wing.label}</h4>
                    <div className={styles.genericModules}>
                      {wing.rooms
                        .filter(({ number }) => visibleRooms.has(number))
                        .map((position) => (
                          <div key={position.number}>{renderRoom(position)}</div>
                        ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </FloorBoard>
        );
      })}
    </div>
  );
}

function FloorBoard({
  label,
  available,
  total,
  level,
  children,
}: {
  label: string;
  available: number;
  total: number;
  level?: string;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <section className={styles.board} aria-labelledby={titleId}>
      <header className={styles.boardHeader}>
        <h3 id={titleId} className="font-heading text-xl leading-tight font-semibold sm:text-2xl">
          {label}
        </h3>
        <div className={styles.boardMetrics}>
          <span className={styles.count} title="Disponibilidade em todas as categorias do andar">
            <span aria-hidden="true" className={styles.availableDot} />
            {available} de {total} livres
          </span>
          {level !== undefined && <span className={styles.floorLevel}>Nível {level}</span>}
        </div>
      </header>
      {children}
    </section>
  );
}

function ArchitecturalDrawing({
  label,
  layout,
  renderRoom,
}: {
  label: string;
  layout: NonNullable<ReturnType<typeof getArchitecturalLayout>>;
  renderRoom: (position: RoomPosition) => ReactNode;
}) {
  const { columns, stairColumn, stairLabel, reception, firstWing, secondWing, secondWingStart } =
    layout;
  const coreEnd = stairColumn + STAIR_WIDTH;
  const StairArrow = reception ? ArrowUp : ArrowDown;

  return (
    <>
      <div className={styles.planViewport}>
        <div
          className={styles.planScroll}
          tabIndex={0}
          role="region"
          aria-label={`Planta do ${label}`}
        >
          <div className={styles.drawing} style={{ '--plan-columns': columns } as CSSProperties}>
            <h4 className={styles.wingLabel} style={{ gridColumn: '1 / -1', gridRow: 1 }}>
              {firstWing.label}
            </h4>
            {layout.upper.map(({ position, column }) => (
              <div
                key={position.number}
                className={styles.module}
                data-facing="upper"
                style={{ gridColumn: column, gridRow: 2 }}
              >
                {renderRoom(position)}
                <span aria-hidden="true" className={styles.door} />
              </div>
            ))}
            <div
              className={styles.stairs}
              style={{ gridColumn: `${stairColumn} / ${coreEnd}`, gridRow: 2 }}
            >
              <span className={styles.stairTreads} aria-hidden="true">
                <StairArrow />
              </span>
              <span>{stairLabel}</span>
            </div>
            {reception && (
              <div
                className={styles.reception}
                style={{ gridColumn: `${coreEnd} / -1`, gridRow: 2 }}
              >
                <DoorOpen aria-hidden="true" className="size-5 shrink-0" />
                <span>{reception}</span>
              </div>
            )}
            <div className={styles.corridor}>
              <span>Corredor central</span>
            </div>
            {layout.lower.map(({ position, column }) => (
              <div
                key={position.number}
                className={styles.module}
                data-facing="lower"
                style={{ gridColumn: column, gridRow: 4 }}
              >
                {renderRoom(position)}
                <span aria-hidden="true" className={styles.door} />
              </div>
            ))}
            <h4
              className={styles.wingLabel}
              style={{ gridColumn: `${secondWingStart} / -1`, gridRow: 5 }}
            >
              {secondWing.label}
            </h4>
          </div>
        </div>
      </div>
      <p className={styles.scrollHint}>
        <MoveHorizontal aria-hidden="true" className="size-4" /> Role para ver toda a planta
      </p>
    </>
  );
}
