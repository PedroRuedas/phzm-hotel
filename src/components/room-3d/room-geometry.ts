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

/**
 * Cores dos acabamentos. As do prédio (lobby, terreno) ficam no topo; as dos quartos foram
 * tiradas das fotos dos apartamentos do Hotel Líder: o Standard (paredes azul-acinzentadas,
 * faixa de madeira âmbar, cortina mostarda, piso cerâmico bege) e o Luxo (paredes creme com
 * lambri de carvalho, porcelanato escuro marmorizado, banheiro branco com granito preto).
 */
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
  // Standard
  bluegray: 0x9ba8ba,
  amber: 0xd9a441,
  amberEdge: 0xb9852a,
  mustard: 0xe3a92a,
  mustardFold: 0xc48a16,
  ceramic: 0xd8c3a2,
  ceramicGrout: 0xb9a587,
  ceramicWall: 0xcfb593,
  smoke: 0x2b2d2f,
  alu: 0xc9cdd1,
  door: 0x4b3022,
  // Luxo
  cream: 0xece2d1,
  oakPanel: 0xc99a64,
  slate: 0x55595b,
  slateGrout: 0x404446,
  whiteTile: 0xf2f0eb,
  whiteGrout: 0xd9d6cf,
  greenMarble: 0x5b6552,
  granite: 0x1d2023,
  blackMetal: 0x1c1c1e,
  blind: 0x8e8f94,
  chair: 0x202024,
  fridge: 0xf4f4f1,
  led: 0xf3fbff,
  // Cama e enxoval (iguais nos dois)
  navy: 0x22306e,
  taupe: 0xb4a58d,
  taupeStitch: 0x998a72,
  towel: 0xfbfbf8,
  acWhite: 0xeae8e2,
} satisfies Record<string, number>;

type Finish = keyof typeof finishes;

const W = ROOM_WIDTH;
const D = ROOM_DEPTH;
const EDGE = W / 2;
const HALF = D / 2;
/** Face interna das paredes (as paredes têm 0,12 m). */
const IN_X = EDGE - 0.12;
const IN_Z = HALF - 0.12;
/** Altura do corte das paredes baixas (vista "casa de bonecas"). */
const CUT = 0.94;
/** Parede da janela vai mais alto para mostrar cortina, persiana e ar-condicionado. */
const TALL = 1.74;

/** Banheiro: canto da entrada (−z) do lado +x. */
const BATH = { x0: -0.06, x1: IN_X, z0: -IN_Z, z1: -0.99 } as const;

function floorGrid(box: Box, finish: Finish, grout: Finish, step: number) {
  box(finish, 0, 0.035, 0, W - 0.03, 0.07, D - 0.03);
  for (let x = -EDGE + step; x < EDGE - 0.05; x += step) {
    box(grout, x, 0.0715, 0, 0.012, 0.004, D - 0.1);
  }
  for (let z = -HALF + step; z < HALF - 0.05; z += step) {
    box(grout, 0, 0.0715, z, W - 0.1, 0.004, 0.012);
  }
}

/** Paredes laterais, parede da entrada (com o vão da porta) e a divisória do banheiro. */
function shell(box: Box, wall: Finish, bathWall: Finish, wainscot?: Finish) {
  for (const x of [-EDGE + 0.06, EDGE - 0.06]) {
    box(wall, x, CUT / 2, 0, 0.12, CUT, D);
    if (wainscot) {
      const face = x < 0 ? -IN_X + 0.012 : IN_X - 0.012;
      // Do lado +x o lambri para na divisória do banheiro.
      const z0 = x < 0 ? -IN_Z : -0.92;
      box(wainscot, face, CUT / 2, (z0 + IN_Z) / 2, 0.024, CUT - 0.02, IN_Z - z0);
      box(wainscot, x < 0 ? x + 0.03 : x - 0.03, CUT + 0.02, 0, 0.18, 0.04, D);
    }
  }
  // Entrada: porta entre x −1,0 e −0,18.
  for (const [x, width] of [
    [-1.37, 0.71],
    [0.77, 1.9],
  ] as const) {
    box(wall, x, CUT / 2, -HALF + 0.06, width, CUT, 0.12);
  }
  box('walnut', -0.59, 0.08, -HALF + 0.06, 0.82, 0.03, 0.14);
  for (const x of [-1.02, -0.16]) box('door', x, CUT / 2, -HALF + 0.06, 0.05, CUT, 0.15);
  // Folha da porta aberta, encostada na parede lateral.
  box('door', -IN_X + 0.03, 0.47, -HALF + 0.55, 0.045, 0.86, 0.8);
  box('brass', -IN_X + 0.08, 0.5, -HALF + 0.85, 0.04, 0.03, 0.1);

  // Divisórias do banheiro: x = −0,12 inteira e z = −0,97 com o vão da porta.
  box(bathWall, -0.12, CUT / 2, (BATH.z0 + BATH.z1) / 2 - 0.01, 0.1, CUT, BATH.z1 - BATH.z0 + 0.04);
  box(bathWall, 1.1, CUT / 2, -0.97, 1.0, CUT, 0.1);
}

function toilet(box: Box, x: number, z: number, facing: 1 | -1, alongX: boolean) {
  // Caixa acoplada encostada na parede, bacia à frente.
  if (alongX) {
    box('porcelain', x, 0.56, z, 0.2, 0.36, 0.42);
    box('porcelain', x + facing * 0.27, 0.27, z, 0.42, 0.38, 0.36);
    box('porcelain', x + facing * 0.29, 0.475, z, 0.44, 0.035, 0.38);
    box('towel', x, 0.8, z + 0.08, 0.1, 0.1, 0.1);
  } else {
    box('porcelain', x, 0.56, z, 0.42, 0.36, 0.2);
    box('porcelain', x, 0.27, z + facing * 0.27, 0.36, 0.38, 0.42);
    box('porcelain', x, 0.475, z + facing * 0.29, 0.38, 0.035, 0.44);
    box('towel', x + 0.12, 0.8, z, 0.1, 0.1, 0.1);
  }
}

/** Revestimento interno do banheiro (paredes externas e divisórias), com juntas. */
function bathCladding(
  box: Box,
  tile: Finish,
  grout: Finish,
  step: number,
  floor: Finish = tile,
  floorGrout: Finish = grout,
) {
  const width = BATH.x1 - BATH.x0;
  const depth = BATH.z1 - BATH.z0;
  const cx = (BATH.x0 + BATH.x1) / 2;
  const cz = (BATH.z0 + BATH.z1) / 2;
  box(tile, cx, CUT / 2, BATH.z0 + 0.01, width, CUT - 0.01, 0.02);
  box(tile, BATH.x1 - 0.01, CUT / 2, cz, 0.02, CUT - 0.01, depth);
  for (let y = step; y < CUT - 0.05; y += step) {
    box(grout, cx, y, BATH.z0 + 0.022, width, 0.008, 0.006);
    box(grout, BATH.x1 - 0.022, y, cz, 0.006, 0.008, depth);
  }
  box(floor, cx, 0.085, cz, width, 0.03, depth);
  for (let x = BATH.x0 + step; x < BATH.x1; x += step) {
    box(floorGrout, x, 0.101, cz, 0.008, 0.003, depth);
  }
  for (let z = BATH.z0 + step; z < BATH.z1; z += step) {
    box(floorGrout, cx, 0.101, z, width, 0.003, 0.008);
  }
}

/** Cama coberta: colcha azul-marinho com a peseira bege acolchoada, como nas fotos. */
function bed(
  box: Box,
  opts: { x: number; z: number; width: number; length: number; alongX: boolean; pillows: number },
) {
  const { x, z, width, length, alongX, pillows } = opts;
  const sx = alongX ? length : width;
  const sz = alongX ? width : length;
  box('linen', x, 0.14, z, sx - 0.06, 0.15, sz - 0.06);
  box('navy', x, 0.37, z, sx + 0.04, 0.42, sz + 0.04);
  // Cabeceira: travesseiros sob a colcha (no fim positivo do eixo do comprimento).
  const head = length / 2 - 0.26;
  for (let i = 0; i < pillows; i++) {
    const offset = pillows === 1 ? 0 : (i - (pillows - 1) / 2) * (width / pillows);
    const pw = width / pillows - 0.1;
    if (alongX) box('navy', x + head, 0.62, z + offset, 0.36, 0.09, pw);
    else box('navy', x + offset, 0.62, z + head, pw, 0.09, 0.36);
  }
  return { sx, sz };
}

/** Peseira acolchoada bege que cobre parte da cama e cai pelas laterais. */
function runner(
  box: Box,
  opts: { x: number; z: number; across: number; span: number; alongX: boolean },
) {
  const { x, z, across, span, alongX } = opts;
  const sx = alongX ? span : across + 0.1;
  const sz = alongX ? across + 0.1 : span;
  box('taupe', x, 0.44, z, sx, 0.3, sz);
  for (let t = -span / 2 + 0.12; t < span / 2; t += 0.12) {
    if (alongX) box('taupeStitch', x + t, 0.592, z, 0.01, 0.004, across + 0.08);
    else box('taupeStitch', x, 0.592, z + t, across + 0.08, 0.004, 0.01);
  }
}

function towels(box: Box, x: number, y: number, z: number) {
  box('towel', x, y + 0.025, z, 0.42, 0.05, 0.3);
  box('towel', x + 0.03, y + 0.07, z - 0.02, 0.3, 0.04, 0.2);
}

/** Apartamento Standard (fotos 1 e 2): duas camas, faixa de madeira, cortina mostarda. */
function standardRoom(box: Box) {
  floorGrid(box, 'ceramic', 'ceramicGrout', 0.45);
  shell(box, 'bluegray', 'ceramicWall');

  // Parede da janela: azul embaixo, faixa de madeira âmbar (cabeceira), janela com cortina.
  const wz = HALF - 0.06;
  box('bluegray', 0, 0.33, wz, W, 0.66, 0.12);
  box('amber', 0, 0.85, IN_Z - 0.02, W - 0.26, 0.38, 0.04);
  box('amberEdge', 0, 1.05, IN_Z - 0.03, W - 0.26, 0.03, 0.07);
  box('bluegray', 0, 0.85, wz, W, 0.38, 0.12);
  box('bluegray', -1.48, 1.39, wz, 0.5, 0.7, 0.12);
  box('bluegray', 1.6, 1.39, wz, 0.25, 0.7, 0.12);
  box('bluegray', 0.11, 1.7, wz, 2.75, 0.08, 0.12);
  box('glass', 0.11, 1.38, wz, 2.75, 0.62, 0.04);
  // Cortina em pregas, do trilho até a faixa de madeira.
  box('metal', 0.25, 1.64, IN_Z - 0.06, 2.75, 0.025, 0.025);
  let fold = 0;
  for (let x = -1.08; x < 1.5; x += 0.09, fold++) {
    const deep = fold % 2 === 0;
    box(deep ? 'mustardFold' : 'mustard', x, 1.33, IN_Z - (deep ? 0.06 : 0.085), 0.09, 0.6, 0.03);
  }
  // Ar-condicionado de janela no alto, à esquerda.
  box('acWhite', -1.42, 1.5, IN_Z - 0.06, 0.52, 0.3, 0.22);
  for (let y = 1.4; y < 1.62; y += 0.04) box('alu', -1.42, y, IN_Z - 0.18, 0.44, 0.012, 0.01);
  // Telefone e tomada na faixa, entre as camas.
  box('screen', -0.33, 0.95, IN_Z - 0.06, 0.16, 0.1, 0.08);
  box('acWhite', -0.12, 0.8, IN_Z - 0.045, 0.08, 0.08, 0.01);

  // Cama de solteiro (esquerda) e de casal (direita), cabeceiras na faixa de madeira.
  const single = { x: -1.1, z: 1.24, width: 0.95, length: 1.92, alongX: false, pillows: 1 };
  bed(box, single);
  runner(box, { x: single.x, z: 0.68, across: single.width, span: 0.78, alongX: false });
  const double = { x: 0.62, z: 1.23, width: 1.42, length: 1.95, alongX: false, pillows: 2 };
  bed(box, double);
  runner(box, { x: double.x, z: 0.62, across: double.width, span: 0.8, alongX: false });
  towels(box, 0.86, 0.6, 0.72);

  // Banheiro (foto 2): azulejo bege, box com porta fumê, vaso, lavatório de coluna.
  bathCladding(box, 'ceramicWall', 'ceramicGrout', 0.33);
  const sx0 = 0.92;
  const sz1 = -1.5;
  box('smoke', (sx0 + BATH.x1) / 2, 0.5, sz1, BATH.x1 - sx0, 0.8, 0.02);
  box('smoke', sx0, 0.5, (BATH.z0 + sz1) / 2, 0.02, 0.8, sz1 - BATH.z0);
  for (const [x, z, w, d] of [
    [(sx0 + BATH.x1) / 2, sz1, BATH.x1 - sx0, 0.035],
    [sx0, (BATH.z0 + sz1) / 2, 0.035, sz1 - BATH.z0],
  ] as const) {
    box('alu', x, 0.11, z, w, 0.03, d);
    box('alu', x, 0.9, z, w, 0.03, d);
  }
  box('alu', sx0, 0.5, sz1, 0.04, 0.82, 0.04);
  box('metal', 1.45, 0.86, BATH.z0 + 0.05, 0.08, 0.05, 0.08);
  box('acWhite', 1.2, 0.6, BATH.z0 + 0.04, 0.22, 0.04, 0.12);
  toilet(box, 0.42, BATH.z0 + 0.12, 1, false);
  box('porcelain', 0.78, 0.2, BATH.z0 + 0.15, 0.17, 0.24, 0.17);
  box('towel', 0.15, 0.105, -1.75, 0.34, 0.012, 0.52);
  // Lavatório de coluna na parede +x.
  box('porcelain', BATH.x1 - 0.22, 0.8, -1.22, 0.4, 0.13, 0.46);
  box('porcelain', BATH.x1 - 0.12, 0.42, -1.22, 0.17, 0.66, 0.2);
  box('metal', BATH.x1 - 0.07, 0.91, -1.22, 0.04, 0.08, 0.03);
}

/** Apartamento Luxo (fotos 3 a 8): casal, bancada sob a janela, TV no pilar, closet aberto. */
function luxuryRoom(box: Box) {
  floorGrid(box, 'slate', 'slateGrout', 0.6);
  shell(box, 'cream', 'whiteTile', 'oakPanel');

  // Parede da janela: lambri até a bancada, persiana cinza, ar split no alto.
  const wz = HALF - 0.06;
  box('cream', 0, 0.48, wz, W, 0.96, 0.12);
  box('oakPanel', 0.25, 0.48, IN_Z - 0.012, W - 0.74, 0.9, 0.024);
  box('cream', -1.1725, 1.35, wz, 1.105, 0.78, 0.12);
  box('cream', 1.6, 1.35, wz, 0.25, 0.78, 0.12);
  box('cream', 0.43, 1.7, wz, 2.1, 0.08, 0.12);
  box('glass', 0.43, 1.31, wz, 2.1, 0.7, 0.04);
  box('blind', 0.43, 1.3, IN_Z - 0.03, 2.05, 0.68, 0.015);
  box('blind', 0.43, 1.64, IN_Z - 0.05, 2.1, 0.06, 0.06);
  box('acWhite', -1.3, 1.6, IN_Z - 0.08, 0.78, 0.22, 0.2);
  box('alu', -1.3, 1.52, IN_Z - 0.18, 0.7, 0.015, 0.02);

  // Bancada de carvalho em balanço, com coluna, telefone e cadeira preta.
  const deskZ = IN_Z - 0.23;
  box('oak', 0.29, 0.76, deskZ, 2.62, 0.045, 0.46);
  box('oakPanel', 0.29, 0.72, deskZ - 0.22, 2.62, 0.04, 0.02);
  box('cream', -0.05, 0.38, deskZ + 0.02, 0.26, 0.72, 0.42);
  box('screen', -0.72, 0.8, deskZ + 0.08, 0.2, 0.06, 0.16);
  box('chair', 0.62, 0.47, 1.48, 0.44, 0.05, 0.44);
  box('chair', 0.62, 0.78, 1.25, 0.42, 0.52, 0.04);
  for (const [dx, dz] of [
    [-0.18, -0.18],
    [0.18, -0.18],
    [-0.18, 0.18],
    [0.18, 0.18],
  ] as const) {
    box('blackMetal', 0.62 + dx, 0.24, 1.48 + dz, 0.025, 0.45, 0.025);
  }

  // Closet aberto de carvalho na parede −x, junto da janela.
  const cx = -IN_X + 0.28;
  const c0 = 1.05;
  const c1 = IN_Z;
  const cz = (c0 + c1) / 2;
  const ch = 1.48;
  box('oakPanel', -IN_X + 0.012, ch / 2 + 0.07, cz, 0.024, ch, c1 - c0);
  for (const z of [c0 + 0.015, c1 - 0.015, 1.68]) box('oak', cx, ch / 2 + 0.07, z, 0.56, ch, 0.03);
  box('oak', cx, ch + 0.07, cz, 0.56, 0.03, c1 - c0);
  box('oak', cx, 0.1, cz, 0.56, 0.06, c1 - c0);
  for (const y of [0.55, 1.0]) box('oak', cx, y, (1.68 + c1) / 2, 0.56, 0.025, c1 - 1.68);
  box('metal', cx, 1.36, (c0 + 1.68) / 2, 0.02, 0.02, 1.68 - c0);
  for (const z of [1.2, 1.3, 1.4]) box('metal', cx, 1.3, z, 0.36, 0.012, 0.01);

  // Pilar com a TV na parede, frigobar embaixo ao lado do closet.
  box('cream', -IN_X + 0.2, TALL / 2, 0.3, 0.4, TALL, 0.4);
  box('oakPanel', -IN_X + 0.2, 0.48, 0.3, 0.42, 0.9, 0.42);
  box('metal', -IN_X + 0.43, 1.24, 0.48, 0.04, 0.46, 0.78);
  box('screen', -IN_X + 0.455, 1.24, 0.48, 0.012, 0.42, 0.74);
  box('fridge', -IN_X + 0.24, 0.34, 0.77, 0.46, 0.54, 0.46);
  box('alu', -IN_X + 0.475, 0.5, 0.77, 0.012, 0.18, 0.03);
  box('free', -IN_X + 0.478, 0.58, 0.95, 0.008, 0.05, 0.03);

  // Cama de casal com a cabeceira na parede +x, voltada para a TV.
  const lux = { x: 0.58, z: 0.05, width: 1.6, length: 2.05, alongX: true, pillows: 0 };
  bed(box, lux);
  box('linen', IN_X - 0.25, 0.66, 0.05, 0.36, 0.12, 1.4);
  runner(box, { x: 0.95, z: 0.05, across: lux.width, span: 1.3, alongX: true });
  towels(box, 0.15, 0.62, 0.15);

  // Banheiro (fotos 6 a 8): azulejo branco, piso escuro, box de vidro com moldura preta,
  // parede do chuveiro em mármore verde, bancada de granito preto com cuba e espelho LED.
  bathCladding(box, 'whiteTile', 'whiteGrout', 0.42, 'slate', 'slateGrout');
  const sx0 = 0.92;
  const sz1 = -1.45;
  box('greenMarble', (sx0 + BATH.x1) / 2, CUT / 2, BATH.z0 + 0.025, BATH.x1 - sx0, CUT, 0.012);
  box('greenMarble', BATH.x1 - 0.025, CUT / 2, (BATH.z0 + sz1) / 2, 0.012, CUT, sz1 - BATH.z0);
  box('glass', (sx0 + BATH.x1) / 2, 0.52, sz1, BATH.x1 - sx0, 0.84, 0.015);
  box('glass', sx0, 0.52, (BATH.z0 + sz1) / 2, 0.015, 0.84, sz1 - BATH.z0);
  box('blackMetal', sx0, 0.52, sz1, 0.03, 0.86, 0.03);
  box('blackMetal', (sx0 + BATH.x1) / 2, 0.94, sz1, BATH.x1 - sx0, 0.025, 0.025);
  box('blackMetal', sx0, 0.94, (BATH.z0 + sz1) / 2, 0.025, 0.025, sz1 - BATH.z0);
  box('metal', 1.45, 0.88, BATH.z0 + 0.06, 0.12, 0.03, 0.12);
  // Bancada de granito com cuba de apoio e espelho com LED (parede −z, mais alta).
  box('whiteTile', 0.62, 1.25, BATH.z0 + 0.012, 0.66, 0.62, 0.024);
  box('granite', 0.62, 0.8, BATH.z0 + 0.22, 0.6, 0.05, 0.42);
  box('granite', 0.62, 0.55, BATH.z0 + 0.22, 0.56, 0.45, 0.4);
  box('porcelain', 0.62, 0.89, BATH.z0 + 0.24, 0.3, 0.13, 0.3);
  box('metal', 0.62, 0.97, BATH.z0 + 0.06, 0.03, 0.12, 0.03);
  box('led', 0.62, 1.27, BATH.z0 + 0.03, 0.46, 0.5, 0.012);
  box('alu', 0.62, 1.55, BATH.z0 + 0.12, 0.5, 0.02, 0.2);
  // Vaso com ducha higiênica, encostado na divisória.
  toilet(box, BATH.x0 + 0.11, -1.42, 1, true);
  box('metal', BATH.x0 + 0.02, 0.6, -1.12, 0.03, 0.12, 0.05);
  box('whiteTile', BATH.x0 + 0.25, 0.104, -1.75, 0.3, 0.008, 0.45);
}

export function furnishedRoom(
  box: Box,
  premium: boolean,
  available: boolean,
  showAvailability = true,
) {
  if (premium) luxuryRoom(box);
  else standardRoom(box);

  if (!showAvailability) return;
  const status = available ? 'free' : 'busy';
  box(status, 0, 0.025, -HALF - 0.018, W - 0.15, 0.05, 0.08);
  box(status, 0, 0.025, HALF + 0.018, W - 0.15, 0.05, 0.08);
  if (!available) box('veil', 0, 1.8, 0, W - 0.11, 0.016, D - 0.12);
}
