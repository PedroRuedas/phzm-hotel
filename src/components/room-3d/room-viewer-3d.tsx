'use client';

import { Minus, Plus, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import { Button } from '@/components/ui/button';

import { createFinishMaterial } from './finish-material';
import { furnishedRoom, type finishes } from './room-geometry';

function mountRoom(host: HTMLDivElement, premium: boolean, onFallback: () => void) {
  const canvas = document.createElement('canvas');
  let renderer: THREE.WebGLRenderer;
  try {
    const context = canvas.getContext('webgl2', { alpha: true, antialias: true });
    if (!context) {
      onFallback();
      return;
    }
    renderer = new THREE.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  } catch {
    onFallback();
    return;
  }
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.17;

  const scene = new THREE.Scene();
  const room = new THREE.Group();
  const geometry = new THREE.BoxGeometry();
  const materials = new Map<keyof typeof finishes, THREE.MeshStandardMaterial>();
  furnishedRoom(
    (finish, x, y, z, width, height, depth) => {
      let material = materials.get(finish);
      if (!material) {
        material = createFinishMaterial(finish);
        materials.set(finish, material);
      }
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.set(x, y, z);
      mesh.scale.set(width, height, depth);
      mesh.castShadow = !material.transparent;
      mesh.receiveShadow = true;
      room.add(mesh);
    },
    premium,
    true,
    false,
  );
  scene.add(room);

  const sky = new THREE.HemisphereLight(0xfff1de, 0xa49c8b, 2);
  const sun = new THREE.DirectionalLight(0xffedcc, 2.5);
  sun.position.set(-4, 8, 5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.radius = 2.6;
  sun.shadow.normalBias = 0.015;
  sun.shadow.bias = -0.00012;
  const fill = new THREE.DirectionalLight(0xd9e8ff, 0.54);
  fill.position.set(5, 5, -6);
  scene.add(sky, sun, fill);

  canvas.className = 'block size-full cursor-grab active:cursor-grabbing';
  canvas.setAttribute('aria-hidden', 'true');
  host.appendChild(canvas);
  const camera = new THREE.PerspectiveCamera(38, 1, 0.05, 150);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.11;
  controls.enablePan = false;
  controls.minDistance = 2;
  controls.minPolarAngle = 0.08;
  controls.maxPolarAngle = Math.PI * 0.475;

  // Fit all eight corners, including the nearest one on a narrow screen.
  const bounds = new THREE.Box3().setFromObject(room);
  const target = bounds.getCenter(new THREE.Vector3());
  const direction = new THREE.Vector3(0.75, 1.25, -1).normalize();
  const right = new THREE.Vector3(direction.z, 0, -direction.x).normalize();
  const up = direction.clone().cross(right);
  const corners: THREE.Vector3[] = [];
  for (const x of [bounds.min.x, bounds.max.x])
    for (const y of [bounds.min.y, bounds.max.y])
      for (const z of [bounds.min.z, bounds.max.z])
        corners.push(new THREE.Vector3(x, y, z).sub(target));

  let animation = 0;
  function requestRender() {
    if (animation) return;
    animation = requestAnimationFrame(() => {
      animation = 0;
      controls.update();
      renderer.render(scene, camera);
    });
  }
  controls.addEventListener('change', requestRender);

  function reset() {
    // Consume pending damping before restoring the original viewing angle.
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = true;
    const vertical = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const horizontal = vertical * camera.aspect;
    const distance = Math.max(
      ...corners.map(
        (corner) =>
          corner.dot(direction) +
          1.13 *
            Math.max(Math.abs(corner.dot(right)) / horizontal, Math.abs(corner.dot(up)) / vertical),
      ),
    );
    controls.maxDistance = distance * 2;
    controls.target.copy(target);
    camera.position.copy(target).addScaledVector(direction, distance);
    controls.update();
    requestRender();
  }

  function resize() {
    const { clientWidth: width, clientHeight: height } = host;
    if (!width || !height) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    reset();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();

  function onContextLost(event: Event) {
    event.preventDefault();
    onFallback();
  }
  canvas.addEventListener('webglcontextlost', onContextLost);
  return {
    reset,
    zoomIn: () => controls.dollyIn(0.8),
    zoomOut: () => controls.dollyOut(0.8),
    dispose() {
      observer.disconnect();
      controls.removeEventListener('change', requestRender);
      cancelAnimationFrame(animation);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      controls.dispose();
      geometry.dispose();
      for (const material of materials.values()) material.dispose();
      sun.shadow.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}

export function RoomViewer3D({
  premium,
  roomName,
  roomTypeName,
}: {
  premium: boolean;
  roomName: string;
  roomTypeName: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const runtime = useRef<ReturnType<typeof mountRoom>>(undefined);
  const [fallback, setFallback] = useState(false);

  useEffect(() => {
    if (fallback || !host.current) return;
    const viewer = mountRoom(host.current, premium, () => setFallback(true));
    runtime.current = viewer;
    return () => {
      viewer?.dispose();
      runtime.current = undefined;
    };
  }, [fallback, premium]);

  return (
    <figure className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="relative h-80 lg:h-96 bg-[radial-gradient(ellipse_at_48%_30%,var(--card),var(--muted)_78%)]">
        {fallback ? (
          <p
            role="status"
            className="grid h-full place-items-center px-4 text-center text-sm text-muted-foreground"
          >
            A visualização 3D está indisponível neste navegador.
          </p>
        ) : (
          <>
            <div ref={host} className="absolute inset-0" />
            <div
              role="group"
              aria-label="Controles da vista do quarto"
              className="absolute top-2 right-2 flex gap-1"
            >
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label="Aproximar"
                onClick={() => runtime.current?.zoomIn()}
              >
                <Plus aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label="Afastar"
                onClick={() => runtime.current?.zoomOut()}
              >
                <Minus aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label="Restaurar vista inicial"
                onClick={() => runtime.current?.reset()}
              >
                <RotateCcw aria-hidden="true" />
              </Button>
            </div>
          </>
        )}
      </div>
      <figcaption className="space-y-0.5 border-t border-border px-3 py-2 text-sm">
        <p className="font-medium">
          Quarto {roomName} · {roomTypeName}
        </p>
        {!fallback && (
          <p className="text-xs text-muted-foreground">
            Arraste para girar · Use a roda ou a pinça para ajustar o zoom.
          </p>
        )}
      </figcaption>
    </figure>
  );
}
