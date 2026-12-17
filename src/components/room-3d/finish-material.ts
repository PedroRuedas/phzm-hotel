import * as THREE from 'three';

import { finishes } from './room-geometry';

export function createFinishMaterial(
  finish: keyof typeof finishes,
  occupied = false,
  filtered = false,
) {
  const glass = finish === 'glass';
  const veil = finish === 'veil';
  const color = new THREE.Color(finishes[finish]);
  if (occupied && finish !== 'busy')
    color.lerp(new THREE.Color(0x737470), 0.52).multiplyScalar(0.68);
  const smoke = finish === 'smoke';
  const opacity = (glass ? 0.37 : veil ? 0.18 : smoke ? 0.72 : 1) * (filtered ? 0.25 : 1);
  return new THREE.MeshStandardMaterial({
    color,
    opacity,
    transparent: opacity < 1,
    depthWrite: opacity === 1,
    roughness: glass || smoke ? 0.25 : 0.88,
    metalness: finish === 'brass' ? 0.35 : 0,
    // O espelho com LED do banheiro do Luxo brilha de leve.
    ...(finish === 'led' ? { emissive: color.clone(), emissiveIntensity: 0.55 } : {}),
  });
}
