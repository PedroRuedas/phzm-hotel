export const ROOM_WIDTH = 3.45;
export const ROOM_DEPTH = 4.65;

export type Box = (
  finish: keyof typeof finishes,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
  depth: number,
) => void;

export const finishes = {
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

export function furnishedRoom(
  box: Box,
  premium: boolean,
  available: boolean,
  showAvailability = true,
) {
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

  if (!showAvailability) return;
  const status = available ? 'free' : 'busy';
  box(status, 0, 0.025, -d / 2 - 0.018, w - 0.15, 0.05, 0.08);
  box(status, 0, 0.025, d / 2 + 0.018, w - 0.15, 0.05, 0.08);
  if (!available) box('veil', 0, 1.56, 0, w - 0.11, 0.016, d - 0.12);
}
