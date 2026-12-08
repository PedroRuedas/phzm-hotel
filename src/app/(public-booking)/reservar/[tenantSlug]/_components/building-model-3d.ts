import * as THREE from 'three';

import {
  BUILDING_DEPTH,
  CORRIDOR_WIDTH,
  FLOOR_HEIGHT,
  LOBBY_LENGTH,
  ROOM_DEPTH,
  ROOM_WIDTH,
  type BuildingLayout,
} from './building-layout-3d';
import type { LocatedRoom } from './room-detail-panel';

type Box = (
  finish: keyof typeof finishes,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
  depth: number,
) => void;

const finishes = {
  plaster: 0xf1e8da,
  concrete: 0xa3a59d,
  trim: 0xc8b7a0,
  pavement: 0xd4cbc0,
  grout: 0xa8a092,
  grass: 0x879974,
  leaves: 0x627d58,
  wood: 0xab764d,
  oak: 0xcc9c71,
  seam: 0xbd8f68,
  walnut: 0x654934,
  tile: 0xd7d4c9,
  porcelain: 0xfdf8ee,
  linen: 0xfaf2e5,
  standard: 0x497d84,
  luxury: 0x893f46,
  rug: 0xd5b198,
  metal: 0x454842,
  brass: 0xc89649,
  screen: 0x26363b,
  glass: 0x85bcc4,
  free: 0x438c71,
  busy: 0x8b5e65,
  veil: 0x524c53,
} satisfies Record<string, number>;

function furnishedRoom(box: Box, premium: boolean, available: boolean) {
  const w = ROOM_WIDTH;
  const d = ROOM_DEPTH;
  const edge = w / 2;
  const finish = premium ? 'luxury' : 'standard';

  box('oak', 0, 0.035, 0, w - 0.03, 0.07, d - 0.03);
  for (let x = -1.42; x < 1.6; x += 0.31) {
    box('seam', x, 0.071, 0, 0.016, 0.009, d - 0.1);
  }
  // The long walls are cut low so the furnishings stay visible from either wing.
  for (const x of [-edge + 0.065, edge - 0.065]) {
    box('plaster', x, 0.44, 0, 0.13, 0.88, d);
    box('trim', x, 0.89, 0, 0.14, 0.045, d);
  }
  for (const [x, width] of [
    [-1.37, 0.71],
    [0.77, 1.9],
  ] as const) {
    box('plaster', x, 0.42, -d / 2 + 0.07, width, 0.84, 0.14);
    box('trim', x, 0.84, -d / 2 + 0.07, width, 0.045, 0.16);
  }
  box('walnut', -0.61, 0.084, -d / 2 + 0.07, 0.82, 0.033, 0.19);
  box('oak', -1.01, 0.39, -1.98, 0.046, 0.65, 0.63);

  const windowZ = d / 2 - 0.07;
  box('plaster', 0, 0.26, windowZ, w, 0.52, 0.14);
  box('plaster', 0, 1.42, windowZ, w, 0.15, 0.14);
  box('glass', 0, 0.93, windowZ, w - 0.24, 0.82, 0.045);
  for (const x of [-edge + 0.1, 0, edge - 0.1]) {
    box('walnut', x, 0.94, windowZ, 0.056, 0.9, 0.089);
  }
  box('trim', 0, 0.52, windowZ, w, 0.065, 0.26);

  // The bed faces the TV. Its headboard and pillows sit against the side wall.
  const bedWidth = premium ? 1.82 : 1.28;
  const bedZ = 0.73;
  if (premium) box('rug', -0.33, 0.091, bedZ, 2.55, 0.04, 2.38);
  box('walnut', -0.56, 0.29, bedZ, 2.1, 0.33, bedWidth + 0.08);
  box('wood', -1.59, 0.58, bedZ, 0.13, 1, bedWidth + 0.15);
  box('linen', -0.56, 0.51, bedZ, 2.03, 0.22, bedWidth);
  box(finish, -0.15, 0.64, bedZ, 1.24, 0.09, bedWidth + 0.07);
  box(premium ? 'brass' : 'linen', 0.32, 0.693, bedZ, 0.15, 0.027, bedWidth + 0.085);
  const pillowOffsets = premium ? [-0.44, 0.44] : [0];
  for (const offset of pillowOffsets) {
    box('porcelain', -1.28, 0.68, bedZ + offset, 0.39, 0.14, 0.58);
  }
  const nightstandZ = bedZ - bedWidth / 2 - 0.3;
  box('wood', -1.34, 0.31, nightstandZ, 0.49, 0.47, 0.47);
  box('walnut', -1.34, 0.56, nightstandZ, 0.52, 0.07, 0.51);
  box(premium ? 'brass' : 'metal', -1.34, 0.66, nightstandZ, 0.075, 0.18, 0.075);
  box('linen', -1.34, 0.8, nightstandZ, 0.24, 0.19, 0.24);

  box('wood', 1.32, 0.58, 0.74, 0.54, 0.105, 1.36);
  box('walnut', 1.45, 0.31, 0.74, 0.25, 0.49, 1.14);
  box('metal', 1.575, 1.045, 0.74, 0.1, 0.59, 1.09);
  box('screen', 1.518, 1.05, 0.74, 0.024, 0.5, 1);
  box('walnut', -1.37, 0.84, -1.4, 0.6, 1.52, 0.75);
  box('wood', -1.056, 0.84, -1.4, 0.045, 1.46, 0.71);
  box(premium ? 'brass' : 'metal', -1.018, 0.84, -1.43, 0.045, 0.25, 0.035);

  if (premium) {
    box('brass', 1.12, 0.23, 1.78, 0.62, 0.29, 0.63);
    box('rug', 1.12, 0.41, 1.78, 0.68, 0.22, 0.68);
    box('luxury', 1.41, 0.63, 1.78, 0.19, 0.52, 0.7);
    for (const z of [1.46, 2.1]) box('luxury', 1.12, 0.55, z, 0.61, 0.19, 0.13);
  }

  box('tile', 0.72, 0.083, -1.64, 1.8, 0.04, 1.29);
  box('plaster', -0.12, 0.49, -1.87, 0.1, 0.83, 0.85);
  box('plaster', 1.17, 0.52, -0.97, 0.96, 0.9, 0.11);
  box('porcelain', 0.33, 0.45, -2.05, 0.5, 0.18, 0.37);
  box('tile', 0.33, 0.546, -2.03, 0.29, 0.025, 0.2);
  box('metal', 0.33, 0.61, -2.18, 0.05, 0.13, 0.07);
  box('porcelain', 1.18, 0.123, -1.67, 0.87, 0.065, 1.11);
  box('glass', 0.745, 0.52, -1.6, 0.045, 0.81, 0.8);

  const status = available ? 'free' : 'busy';
  box(status, 0, 0.025, -d / 2 - 0.018, w - 0.15, 0.05, 0.08);
  box(status, 0, 0.025, d / 2 + 0.018, w - 0.15, 0.05, 0.08);
  if (!available) box('veil', 0, 1.56, 0, w - 0.11, 0.016, d - 0.12);
}

export const ROOM_BADGE_WIDTH = 1.52;
export const ROOM_BADGE_HEIGHT = 1.03;

function spriteLabel(label: string, width: number, height: number, number?: 'free' | 'busy') {
  const canvas = document.createElement('canvas');
  canvas.width = number ? 128 : 512;
  canvas.height = number ? 92 : 100;
  const context = canvas.getContext('2d')!;
  context.beginPath();
  context.roundRect(5, 5, canvas.width - 10, canvas.height - 10, number ? 24 : 22);
  context.fillStyle = number === 'free' ? '#113e35' : number === 'busy' ? '#593b40' : '#f6f1e6';
  context.fill();
  context.strokeStyle = number === 'free' ? '#91d6b5' : number === 'busy' ? '#e0b1b7' : '#a99e89';
  context.lineWidth = number ? 4 : 5;
  context.stroke();
  context.fillStyle = number ? '#fff8ec' : '#303d36';
  context.font = number ? '700 52px system-ui' : '650 43px system-ui';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText(label, canvas.width / 2, canvas.height / 2, canvas.width - 22);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, toneMapped: false, depthWrite: false }),
  );
  sprite.scale.set(width, height, 1);
  return sprite;
}

export function buildModel(scene: THREE.Scene, layout: BuildingLayout, entries: LocatedRoom[]) {
  const roomByNumber = new Map(entries.map((entry) => [entry.room.number, entry]));
  const unitBox = new THREE.BoxGeometry();
  const materials = new Map<string, THREE.MeshStandardMaterial>();
  const hitMaterial = new THREE.MeshBasicMaterial({ visible: false });
  const frameMaterial = new THREE.MeshBasicMaterial({ color: 0xb8c7ff, toneMapped: false });
  const hoverMaterial = new THREE.MeshBasicMaterial({ color: 0xf3cd80, toneMapped: false });
  const dummy = new THREE.Object3D();

  function materialFor(finish: keyof typeof finishes, occupied: boolean, filtered: boolean) {
    const key = `${finish}/${occupied}/${filtered}`;
    const existing = materials.get(key);
    if (existing) return existing;
    const glass = finish === 'glass';
    const veil = finish === 'veil';
    const color = new THREE.Color(finishes[finish]);
    if (occupied && finish !== 'busy')
      color.lerp(new THREE.Color(0x737470), 0.52).multiplyScalar(0.68);
    const opacity = (glass ? 0.37 : veil ? 0.18 : 1) * (filtered ? 0.25 : 1);
    const material = new THREE.MeshStandardMaterial({
      color,
      opacity,
      transparent: opacity < 1,
      depthWrite: opacity === 1,
      roughness: glass ? 0.25 : 0.88,
      metalness: finish === 'brass' ? 0.35 : 0,
    });
    materials.set(key, material);
    return material;
  }

  function batch(parent: THREE.Group, category?: string) {
    const parts = new Map<THREE.Material, { matrices: THREE.Matrix4[]; dim: THREE.Material }>();
    function painter(centerX = 0, centerZ = 0, side = 1, occupied = false): Box {
      return (finish, x, y, z, width, height, depth) => {
        const material = materialFor(finish, occupied, false);
        let part = parts.get(material);
        if (!part) {
          part = { matrices: [], dim: category ? materialFor(finish, occupied, true) : material };
          parts.set(material, part);
        }
        dummy.position.set(centerX + x * side, y, centerZ + z * side);
        dummy.scale.set(width, height, depth);
        dummy.updateMatrix();
        part.matrices.push(dummy.matrix.clone());
      };
    }

    function flush() {
      return Array.from(parts, ([material, { matrices, dim }]) => {
        const mesh = new THREE.InstancedMesh(unitBox, material, matrices.length);
        matrices.forEach((matrix, index) => mesh.setMatrixAt(index, matrix));
        mesh.castShadow = !material.transparent;
        mesh.receiveShadow = true;
        parent.add(mesh);
        return (filter: string | null) => {
          mesh.material = filter && category && filter !== category ? dim : material;
          mesh.castShadow = !mesh.material.transparent;
        };
      });
    }
    return { painter, flush };
  }

  const base = new THREE.Group();
  scene.add(base);
  const terrain = batch(base);
  const box = terrain.painter();
  const span = LOBBY_LENGTH + layout.length;
  box('grass', -0.65, -0.46, 0, span + 4.6, 0.24, BUILDING_DEPTH + 3.5);
  box('concrete', 0, -0.18, 0, span, 0.35, BUILDING_DEPTH);
  box('pavement', layout.entrance - 1.47, -0.28, 0, 2.92, 0.24, BUILDING_DEPTH + 2.7);
  box('pavement', 0, -0.29, 0, span + 1.5, 0.22, BUILDING_DEPTH + 1.0);
  for (let z = -BUILDING_DEPTH / 2 - 1; z < BUILDING_DEPTH / 2 + 1.4; z += 0.9) {
    box('grout', layout.entrance - 1.47, -0.155, z, 2.92, 0.012, 0.027);
  }
  for (const z of [-1, 1]) {
    for (let x = layout.entrance + 2; x < span / 2; x += 4.2) {
      box('trim', x, -0.19, z * (BUILDING_DEPTH / 2 + 1.03), 1.13, 0.31, 0.74);
      box('leaves', x, 0.01, z * (BUILDING_DEPTH / 2 + 1.03), 0.94, 0.43, 0.56);
    }
  }
  terrain.flush();

  const floors = layout.floors.map((floor, index) => {
    const group = new THREE.Group();
    scene.add(group);
    const structure = batch(group);
    const slab = structure.painter();
    const floorSpan = floor.length + LOBBY_LENGTH;
    const center = layout.entrance + floorSpan / 2;
    function deck(x: number, z: number, width: number, depth: number) {
      if (index > 0) slab('concrete', x, -0.15, z, width, 0.3, depth);
      slab('tile', x, 0.006, z, width, 0.028, depth);
    }
    if (index === 0) {
      deck(center, 0, floorSpan, BUILDING_DEPTH);
    } else {
      // The stair from below arrives through a rectangular opening in the lobby.
      const near = 0.58;
      const far = 4.72;
      const lower = -3.36;
      const upper = -1.58;
      deck(layout.entrance + near / 2, 0, near, BUILDING_DEPTH);
      deck(layout.entrance + (far + floorSpan) / 2, 0, floorSpan - far, BUILDING_DEPTH);
      deck(
        layout.entrance + (near + far) / 2,
        (lower - BUILDING_DEPTH / 2) / 2,
        far - near,
        lower + BUILDING_DEPTH / 2,
      );
      deck(
        layout.entrance + (near + far) / 2,
        (upper + BUILDING_DEPTH / 2) / 2,
        far - near,
        BUILDING_DEPTH / 2 - upper,
      );
    }
    slab('pavement', center, 0.025, 0, floorSpan, 0.035, CORRIDOR_WIDTH);
    for (let x = layout.entrance + 0.6; x < layout.entrance + floorSpan; x += 0.87) {
      slab('grout', x, 0.046, 0, 0.018, 0.008, CORRIDOR_WIDTH);
    }
    for (const z of [-1, 1]) {
      slab('trim', center, -0.034, z * (BUILDING_DEPTH / 2 + 0.02), floorSpan, 0.15, 0.11);
    }

    const lobby = structure.painter(layout.entrance);
    const signs: THREE.Sprite[] = [];
    if (index === 0) {
      lobby('metal', -0.65, 2.12, 0, 1.52, 0.18, 3.65);
      lobby('wood', -0.67, 2.015, 0, 1.4, 0.065, 3.58);
      for (const z of [-1.68, 1.68]) lobby('metal', -1.32, 0.9, z, 0.12, 2.25, 0.12);
      lobby('wood', 2.63, 0.48, 3.5, 2.65, 0.91, 0.87);
      lobby('porcelain', 2.63, 0.98, 3.5, 2.76, 0.12, 1);
      lobby('brass', 2.63, 0.19, 3.05, 2.65, 0.045, 0.03);
      lobby('screen', 2.32, 1.16, 3.57, 0.37, 0.28, 0.1);
      const reception = spriteLabel('Recepção', 2.28, 0.49);
      reception.position.set(layout.entrance + 2.7, 1.52, 3.5);
      group.add(reception);
      signs.push(reception);
    }
    if (index + 1 < layout.floors.length) {
      const count = 14;
      const run = 0.285;
      for (let step = 0; step < count; step++) {
        const height = ((step + 1) * FLOOR_HEIGHT) / count;
        const x = 0.74 + step * run;
        lobby('concrete', x, height / 2, -2.48, run + 0.01, height, 1.46);
        lobby('wood', x, height, -2.48, run + 0.032, 0.055, 1.5);
        for (const z of [-3.25, -1.71]) {
          lobby('metal', x, height + 0.38, z, 0.052, 0.79, 0.052);
          lobby('wood', x, height + 0.79, z, run + 0.035, 0.075, 0.095);
        }
      }
      lobby('concrete', 5.14, FLOOR_HEIGHT - 0.1, -2.48, 1.06, 0.2, 1.46);
    }
    if (index > 0) {
      for (const z of [-3.4, -1.54]) {
        lobby('wood', 2.63, 0.85, z, 4.2, 0.08, 0.09);
        for (let x = 0.57; x < 4.73; x += 0.68) {
          lobby('metal', x, 0.43, z, 0.062, 0.85, 0.062);
        }
      }
      lobby('wood', 0.56, 0.85, -2.47, 0.08, 0.08, 1.9);
      lobby('metal', 0.56, 0.43, -2.47, 0.062, 0.85, 0.062);
    }
    structure.flush();

    for (const sign of floor.signs) {
      const label = spriteLabel(sign.label, 3.35, 0.59);
      label.position.set(sign.x, 0.55, sign.side * 0.76);
      group.add(label);
      signs.push(label);
    }
    if (floor.landmark && index + 1 < layout.floors.length) {
      const stairs = spriteLabel('Escada', 1.55, 0.41);
      stairs.position.set(layout.entrance + 1.55, 0.8, -0.65);
      group.add(stairs);
      signs.push(stairs);
    }

    const batches = new Map<string, ReturnType<typeof batch>>();
    const rooms = floor.rooms.flatMap(({ number, x, z, side }) => {
      const entry = roomByNumber.get(number);
      if (!entry) return [];
      const { room, category } = entry;
      const available = room.available && room.perNight !== null;
      let categoryBatch = batches.get(category.name);
      if (!categoryBatch) {
        categoryBatch = batch(group, category.name);
        batches.set(category.name, categoryBatch);
      }
      furnishedRoom(categoryBatch.painter(x, z, side, !available), category.premium, available);
      const pick = new THREE.Mesh(unitBox, hitMaterial);
      pick.scale.set(ROOM_WIDTH, 1.93, ROOM_DEPTH);
      pick.position.set(x, 0.965, z);
      group.add(pick);
      const badge = spriteLabel(
        number,
        ROOM_BADGE_WIDTH,
        ROOM_BADGE_HEIGHT,
        available ? 'free' : 'busy',
      );
      // Draw room numbers above the cutaway, including at shallow viewing angles.
      badge.material.depthTest = false;
      badge.renderOrder = 1;
      badge.position.set(x, 1.98, z + side * 0.35);
      group.add(badge);
      const roomModel = { entry, group, x, z, side, pick, badge };
      pick.userData.room = roomModel;
      badge.userData.room = roomModel;
      return [roomModel];
    });
    const updateCategory = [...batches.values()].flatMap((value) => value.flush());
    return { id: floor.id, group, rooms, signs, updateCategory };
  });

  function frame(material: THREE.Material, elevation: number, thickness: number) {
    const outline = new THREE.Group();
    for (const side of [-1, 1]) {
      const long = new THREE.Mesh(unitBox, material);
      long.position.set((side * ROOM_WIDTH) / 2, elevation, 0);
      long.scale.set(thickness, thickness, ROOM_DEPTH + thickness);
      outline.add(long);
      const short = new THREE.Mesh(unitBox, material);
      short.position.set(0, elevation, (side * ROOM_DEPTH) / 2);
      short.scale.set(ROOM_WIDTH, thickness, thickness);
      outline.add(short);
    }
    outline.visible = false;
    scene.add(outline);
    return outline;
  }

  const selectedFrame = frame(frameMaterial, 0.98, 0.072);
  const hoverFrame = frame(hoverMaterial, 0.09, 0.059);
  return {
    floors,
    rooms: new Map(
      floors.flatMap((floor) => floor.rooms.map((room) => [room.entry.room.number, room])),
    ),
    hoverFrame,
    selectedFrame,
    dispose() {
      unitBox.dispose();
      for (const material of materials.values()) material.dispose();
      for (const material of [hitMaterial, frameMaterial, hoverMaterial]) material.dispose();
      scene.traverse((object) => {
        if (object instanceof THREE.Sprite) {
          object.material.map?.dispose();
          object.material.dispose();
        }
        if (object instanceof THREE.InstancedMesh) object.dispose();
      });
    },
  };
}

export type BuildingModel = ReturnType<typeof buildModel>;
export type SceneRoom = BuildingModel['floors'][number]['rooms'][number];
