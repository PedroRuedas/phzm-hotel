import { mkdirSync, writeFileSync } from 'node:fs';

import { build } from 'esbuild';

// Empacota o worker em dist/worker.js (ESM). Dependências ficam externas e são
// resolvidas do node_modules em tempo de execução; os aliases `@/` do tsconfig
// são resolvidos pelo esbuild.
await build({
  entryPoints: ['src/worker/index.ts'],
  outfile: 'dist/worker.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  packages: 'external',
  tsconfig: 'tsconfig.json',
  logLevel: 'info',
});

// Faz o Node tratar dist/worker.js como ESM sem reparse nem aviso.
mkdirSync('dist', { recursive: true });
writeFileSync('dist/package.json', '{ "type": "module" }\n');
