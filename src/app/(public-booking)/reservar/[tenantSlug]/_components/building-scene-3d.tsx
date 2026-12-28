'use client';

import { ArrowLeft, Minus, Plus, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import type { FloorDefinition } from '@/brands/floor-plan';
import { Button } from '@/components/ui/button';
import { formatBRL } from '@/lib/money';

import { BUILDING_DEPTH, FLOOR_HEIGHT, LOBBY_LENGTH, layoutBuilding } from './building-layout-3d';
import {
  buildModel,
  ROOM_BADGE_HEIGHT,
  ROOM_BADGE_WIDTH,
  type SceneRoom,
} from './building-model-3d';
import { roomStatus, type LocatedRoom } from './room-detail-panel';

interface View {
  activeFloor: string | null;
  category: string | null;
  selected: string | undefined;
}

interface Tooltip {
  entry: LocatedRoom;
  left: number;
  top: number;
  above: boolean;
}

function mountScene(
  host: HTMLDivElement,
  floors: readonly FloorDefinition[],
  rooms: LocatedRoom[],
  onTooltip: (tooltip: Tooltip | null) => void,
  onSelect: (number: string) => void,
  onFallback: () => void,
) {
  const canvas = document.createElement('canvas');
  let renderer: THREE.WebGLRenderer;
  try {
    const context = canvas.getContext('webgl2', { antialias: true, alpha: true });
    if (!context) {
      onFallback();
      return;
    }
    renderer = new THREE.WebGLRenderer({ canvas, context, antialias: true, alpha: true });
  } catch {
    onFallback();
    return;
  }
  canvas.className = 'block size-full';
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cursor = 'grab';
  host.appendChild(canvas);

  const layout = layoutBuilding(floors);
  const span = LOBBY_LENGTH + layout.length;
  const scene = new THREE.Scene();
  const model = buildModel(scene, layout, rooms);
  const camera = new THREE.PerspectiveCamera(
    39,
    1,
    0.12,
    Math.max(140, span * 6 + floors.length * 45),
  );
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.11;
  controls.minDistance = 2.8;
  controls.maxDistance = camera.far * 0.8;
  controls.minPolarAngle = 0.14;
  controls.maxPolarAngle = Math.PI * 0.475;
  controls.enablePan = false;

  renderer.setClearColor(0, 0);
  renderer.shadowMap.enabled = true;
  // Three r187 folds PCFSoftShadowMap into PCFShadowMap. Radius controls its soft edge.
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.17;

  const sky = new THREE.HemisphereLight(0xfff1de, 0xa49c8b, 2.0);
  const sun = new THREE.DirectionalLight(0xffedcc, 2.5);
  sun.position.set(-span * 0.34, 44 + floors.length * 5, 26);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.normalBias = 0.026;
  sun.shadow.bias = -0.00012;
  sun.shadow.radius = 2.6;
  const shadowSize = Math.max(16, span * 0.78 + floors.length * 3);
  sun.shadow.camera.left = -shadowSize;
  sun.shadow.camera.right = shadowSize;
  sun.shadow.camera.top = shadowSize;
  sun.shadow.camera.bottom = -shadowSize;
  sun.shadow.camera.far = 160 + shadowSize;
  sun.shadow.camera.updateProjectionMatrix();
  const fill = new THREE.DirectionalLight(0xd9e8ff, 0.54);
  fill.position.set(13, 15, -18);
  scene.add(sky, sun, fill);

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const previousPosition = new THREE.Vector3();
  const previousOrientation = new THREE.Quaternion();
  const positionGoal = new THREE.Vector3();
  const targetGoal = new THREE.Vector3();
  const floorGoals = model.floors.map(() => new THREE.Vector3());
  const inactiveFloors = new Set<string>();
  const touchPointers = new Set<number>();
  let pickVolumes: THREE.Mesh[] = [];
  let pickBadges: THREE.Sprite[] = [];
  let view: View | undefined;
  let picked: SceneRoom | undefined;
  let hovered: SceneRoom | undefined;
  let mouse: { x: number; y: number } | undefined;
  let pressed: { id: number; x: number; y: number } | undefined;
  let started = false;
  let flying = false;
  let manualCamera = false;
  let dirty = true;
  let pickDirty = false;
  let animation = 0;
  let lastFrame = 0;

  function updateFrame(frame: THREE.Group, room?: SceneRoom) {
    frame.visible = Boolean(room?.group.visible);
    if (room) frame.position.set(room.x, 0, room.z).add(room.group.position);
  }

  function aim(animate: boolean) {
    const direction = new THREE.Vector3(-0.46, 0.91, 1);
    const half = new THREE.Vector3(span / 2 + 2.9, 1.85, BUILDING_DEPTH / 2 + 2.1);
    const highestFloor = Math.max(
      0,
      ...floorGoals.map((goal, i) => {
        const floor = model.floors[i];
        return floor && !inactiveFloors.has(floor.id) ? goal.y : 0;
      }),
    );
    const farthestFloor = Math.min(
      0,
      ...floorGoals.map((goal, i) => {
        const floor = model.floors[i];
        return floor && !inactiveFloors.has(floor.id) ? goal.z : 0;
      }),
    );
    targetGoal.set(-0.55, highestFloor / 2 + 0.55, farthestFloor / 2);
    half.y += highestFloor / 2;
    half.z -= farthestFloor / 2;
    if (picked) {
      const index = model.floors.findIndex(({ group }) => group === picked?.group);
      const goal = floorGoals[index];
      targetGoal.set(picked.x, 0.69, picked.z);
      if (goal) targetGoal.add(goal);
      direction.set(-0.52, 1.18, -picked.side);
      half.set(1.83, 0.98, 2.36);
    }
    direction.normalize();
    const right = new THREE.Vector3(direction.z, 0, -direction.x).normalize();
    const up = direction.clone().cross(right);
    const vertical = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const horizontal = vertical * camera.aspect;
    const corner = new THREE.Vector3();
    let distance = 0;
    for (const x of [-half.x, half.x]) {
      for (const y of [-half.y, half.y]) {
        for (const z of [-half.z, half.z]) {
          corner.set(x, y, z);
          const projected = Math.max(
            Math.abs(corner.dot(right)) / horizontal,
            Math.abs(corner.dot(up)) / vertical,
          );
          distance = Math.max(distance, corner.dot(direction) + projected * (picked ? 1.13 : 1.04));
        }
      }
    }
    positionGoal.copy(targetGoal).addScaledVector(direction, distance);
    flying = animate;
    manualCamera = false;
    if (!animate) {
      camera.position.copy(positionGoal);
      controls.target.copy(targetGoal);
      controls.update();
    }
    dirty = true;
  }

  function hitRoom(x: number, y: number): SceneRoom | undefined {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    pointer.set(((x - rect.left) / rect.width) * 2 - 1, -((y - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(pointer, camera);
    const hit =
      raycaster.intersectObjects(pickBadges, false)[0] ??
      raycaster.intersectObjects(pickVolumes, false)[0];
    return hit?.object.userData.room;
  }

  function clearHover() {
    if (hovered) {
      hovered = undefined;
      onTooltip(null);
      dirty = true;
    }
    canvas.style.cursor = pressed ? 'grabbing' : 'grab';
  }

  function trackHover() {
    if (!mouse || pressed) return;
    const { x, y } = mouse;
    const room = hitRoom(x, y);
    if (!room) {
      clearHover();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    hovered = room;
    canvas.style.cursor = 'pointer';
    const above = y - rect.top > rect.height * 0.58;
    onTooltip({
      entry: room.entry,
      left: Math.max(8, Math.min(x - rect.left + 13, rect.width - 230)),
      top: y - rect.top + (above ? -14 : 15),
      above,
    });
    dirty = true;
  }

  function setView(next: View) {
    const focusedRoom = next.selected ? model.rooms.get(next.selected) : undefined;
    // The other floor can cross the sightline to a room on a narrow viewport.
    const focusFloor = next.activeFloor || focusedRoom?.entry.floorId || null;
    const previousFloor = view && (view.activeFloor || picked?.entry.floorId || null);
    const floorChanged = focusFloor !== previousFloor;
    const categoryChanged = next.category !== view?.category;
    const selectionChanged = next.selected !== view?.selected;
    if (!floorChanged && !categoryChanged && !selectionChanged) return;
    view = next;
    picked = focusedRoom;
    inactiveFloors.clear();
    pickVolumes = [];
    pickBadges = [];
    model.floors.forEach((floor, index) => {
      const visible = !focusFloor || focusFloor === floor.id;
      if (!visible) inactiveFloors.add(floor.id);
      const goal = floorGoals[index]!;
      if (floorChanged) {
        const exploded = !focusFloor;
        const levelY = index * (exploded ? 11.35 : FLOOR_HEIGHT);
        if (visible) {
          if (!floor.group.visible) {
            floor.group.position.set(0, levelY + (index === 0 ? -3.1 : 4), index * -2.2);
          }
          floor.group.visible = true;
          goal.set(0, levelY, exploded ? index * -2.2 : 0);
        } else {
          goal.set(
            0,
            index === 0 ? -3.1 : Math.max(floor.group.position.y + 4, index * 12),
            index * -3,
          );
        }
        if (!started) {
          floor.group.position.copy(goal);
          floor.group.visible = visible;
        }
      }
      if (categoryChanged) {
        floor.updateCategory.forEach((update) => update(next.category));
      }
      for (const sign of floor.signs) sign.visible = !picked;
      for (const room of floor.rooms) {
        const matched = !next.category || room.entry.category.name === next.category;
        const badgeScale = !picked ? 1 : room === picked ? 0.62 : 0.48;
        room.badge.scale.set(ROOM_BADGE_WIDTH * badgeScale, ROOM_BADGE_HEIGHT * badgeScale, 1);
        room.badge.material.opacity = !matched ? 0.26 : picked && room !== picked ? 0.75 : 1;
        if (visible && matched) {
          pickVolumes.push(room.pick);
          pickBadges.push(room.badge);
        }
      }
    });
    clearHover();
    mouse = undefined;
    if (floorChanged || selectionChanged || !started) aim(started);
    renderer.shadowMap.needsUpdate = true;
    dirty = true;
    started = true;
  }

  function resize() {
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (!width || !height) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    const aspect = width / height;
    const aspectChanged = Math.abs(camera.aspect - aspect) > 0.001;
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    if (aspectChanged && !manualCamera) aim(flying);
    dirty = true;
  }
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();

  function tick(time: number) {
    animation = requestAnimationFrame(tick);
    if (!started) return;
    const dt = Math.min(0.15, (time - (lastFrame || time)) / 1000);
    lastFrame = time;
    const step = 1 - Math.exp(-7.5 * dt);
    let moved = false;
    model.floors.forEach(({ id, group }, i) => {
      const goal = floorGoals[i]!;
      if (!group.visible || group.position.equals(goal)) return;
      group.position.lerp(goal, step);
      if (group.position.distanceToSquared(goal) < 0.0025) {
        group.position.copy(goal);
        group.visible = !inactiveFloors.has(id);
      }
      moved = true;
    });
    if (flying) {
      camera.position.lerp(positionGoal, step);
      controls.target.lerp(targetGoal, step);
      if (
        camera.position.distanceToSquared(positionGoal) +
          controls.target.distanceToSquared(targetGoal) <
        0.001
      ) {
        camera.position.copy(positionGoal);
        controls.target.copy(targetGoal);
        flying = false;
      }
    }
    controls.update(dt);
    const cameraChanged =
      camera.position.distanceToSquared(previousPosition) > 1e-10 ||
      1 - Math.abs(camera.quaternion.dot(previousOrientation)) > 1e-10;
    if (moved || cameraChanged || pickDirty) {
      scene.updateMatrixWorld(true);
      camera.updateMatrixWorld();
      if (pickDirty || hovered) trackHover();
      pickDirty = false;
    }
    if (moved) renderer.shadowMap.needsUpdate = true;
    if (moved || cameraChanged || dirty) {
      updateFrame(model.selectedFrame, picked);
      updateFrame(model.hoverFrame, hovered === picked ? undefined : hovered);
      renderer.render(scene, camera);
      previousPosition.copy(camera.position);
      previousOrientation.copy(camera.quaternion);
      dirty = false;
    }
  }
  animation = requestAnimationFrame(tick);

  function onPointerDown(event: PointerEvent) {
    if (event.pointerType === 'touch') touchPointers.add(event.pointerId);
    if (touchPointers.size > 1) {
      flying = false;
      manualCamera = true;
    }
    if (event.button !== 0 || touchPointers.size > 1) pressed = undefined;
    else pressed = { id: event.pointerId, x: event.clientX, y: event.clientY };
    clearHover();
  }

  function onPointerMove(event: PointerEvent) {
    if (
      pressed?.id === event.pointerId &&
      Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > 6
    ) {
      pressed = undefined;
      flying = false;
      manualCamera = true;
    }
    if (event.pointerType !== 'touch' && event.buttons === 0) {
      mouse = { x: event.clientX, y: event.clientY };
      pickDirty = true;
    }
  }

  function endPointer(event: PointerEvent) {
    touchPointers.delete(event.pointerId);
    const wasPress =
      pressed?.id === event.pointerId &&
      Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) <= 6;
    pressed = undefined;
    canvas.style.cursor = 'grab';
    if (event.type !== 'pointerup' || !wasPress) return;
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld();
    const room = hitRoom(event.clientX, event.clientY);
    if (room) onSelect(room.entry.room.number);
  }

  function leave() {
    mouse = undefined;
    clearHover();
  }

  function wheel() {
    flying = false;
    manualCamera = true;
  }

  function contextLost(event: Event) {
    event.preventDefault();
    cancelAnimationFrame(animation);
    onFallback();
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('pointerleave', leave);
  canvas.addEventListener('wheel', wheel, { passive: true });
  canvas.addEventListener('webglcontextlost', contextLost);

  return {
    setView,
    reset: () => aim(true),
    zoom(inward: boolean) {
      flying = false;
      manualCamera = true;
      if (inward) controls.dollyIn(0.8);
      else controls.dollyOut(0.8);
      dirty = true;
    },
    dispose() {
      clearHover();
      cancelAnimationFrame(animation);
      observer.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', endPointer);
      canvas.removeEventListener('pointercancel', endPointer);
      canvas.removeEventListener('pointerleave', leave);
      canvas.removeEventListener('wheel', wheel);
      canvas.removeEventListener('webglcontextlost', contextLost);
      controls.dispose();
      model.dispose();
      sun.shadow.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}

export function BuildingScene3D({
  floors,
  rooms,
  activeFloor,
  category,
  selected,
  empty,
  onSelect,
  onBack,
  onFallback,
}: View & {
  floors: readonly FloorDefinition[];
  rooms: LocatedRoom[];
  empty: boolean;
  onSelect: (number: string) => void;
  onBack: () => void;
  onFallback: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const runtime = useRef<ReturnType<typeof mountScene>>(undefined);
  const [tooltip, setTooltip] = useState<Tooltip | null>(null);

  useEffect(() => {
    if (!host.current) return;
    const scene = mountScene(host.current, floors, rooms, setTooltip, onSelect, onFallback);
    runtime.current = scene;
    return () => {
      scene?.dispose();
      runtime.current = undefined;
    };
  }, [floors, rooms, onSelect, onFallback]);

  useEffect(() => {
    runtime.current?.setView({ activeFloor, category, selected });
  }, [activeFloor, category, selected, floors, rooms, onSelect, onFallback]);

  return (
    <div className="relative isolate h-[460px] min-w-0 overflow-hidden rounded-xl border border-border bg-[radial-gradient(ellipse_at_48%_30%,var(--card),var(--muted)_78%)] sm:h-[560px] lg:h-[620px]">
      <div ref={host} className="absolute inset-0" />
      <div
        role="group"
        aria-label="Controles da maquete 3D"
        className="absolute top-3 right-3 left-3 flex flex-wrap justify-end gap-1.5"
      >
        {selected && (
          <Button variant="outline" className="h-11 shadow-sm" onClick={onBack}>
            <ArrowLeft aria-hidden="true" /> Voltar à vista do prédio
          </Button>
        )}
        <Button
          variant="outline"
          size="icon"
          className="size-11 shadow-sm"
          aria-label="Zoom +"
          onClick={() => runtime.current?.zoom(true)}
        >
          <Plus aria-hidden="true" />
        </Button>
        <Button
          variant="outline"
          size="icon"
          className="size-11 shadow-sm"
          aria-label="Zoom -"
          onClick={() => runtime.current?.zoom(false)}
        >
          <Minus aria-hidden="true" />
        </Button>
        <Button
          variant="outline"
          size="icon"
          className="size-11 shadow-sm"
          aria-label="Resetar vista"
          onClick={() => runtime.current?.reset()}
        >
          <RotateCcw aria-hidden="true" />
        </Button>
      </div>
      {empty && (
        <p
          role="status"
          className="pointer-events-none absolute top-16 left-3 rounded-md bg-card px-3 py-2 text-sm text-muted-foreground shadow-sm"
        >
          Nenhum apartamento para estes filtros.
        </p>
      )}
      {tooltip && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute max-w-[min(14rem,calc(100%_-_1rem))] rounded-lg border border-border bg-card px-3 py-2 text-xs text-card-foreground shadow-lg ${tooltip.above ? '-translate-y-full' : ''}`}
          style={{ left: tooltip.left, top: tooltip.top }}
        >
          <p className="text-sm font-semibold">Apartamento {tooltip.entry.room.number}</p>
          <p>
            {tooltip.entry.category.filterLabel} · {roomStatus(tooltip.entry.room)}
          </p>
          <p className="mt-0.5 font-medium">
            {tooltip.entry.room.perNight === null
              ? 'Sem tarifa para esta ocupação'
              : `${formatBRL(tooltip.entry.room.perNight)} na primeira diária`}
          </p>
        </div>
      )}
      <p className="pointer-events-none absolute right-3 bottom-3 left-3 w-fit rounded-md border border-border bg-card/95 px-2.5 py-1.5 text-xs text-muted-foreground shadow-sm">
        Arraste para girar · Scroll para zoom · Clique em um apartamento para ver por dentro
      </p>
    </div>
  );
}
