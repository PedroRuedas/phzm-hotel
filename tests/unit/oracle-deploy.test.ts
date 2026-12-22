import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const compose = read('deploy/oracle/docker-compose.yml');
const dockerfile = read('Dockerfile');
const autoDeploy = read('deploy/oracle/auto-deploy.sh');

/** Linhas de um estágio do Dockerfile: do `FROM ... AS <nome>` até o próximo `FROM`. */
function stage(name: string): string[] {
  const lines = dockerfile.split(/\r?\n/);
  const start = lines.findIndex((line) =>
    new RegExp(`^FROM\\s+\\S+\\s+AS\\s+${name}\\s*$`, 'i').test(line),
  );
  expect(start, `estágio ${name}`).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^FROM\s/i.test(line));
  return end === -1 ? rest : rest.slice(0, end);
}

describe('deploy da VM Oracle', () => {
  it('todo serviço do compose tem limite de logs', () => {
    const servicesBlock = compose.slice(
      compose.indexOf('\nservices:'),
      compose.indexOf('\nvolumes:'),
    );
    const serviceNames = servicesBlock
      .split(/\r?\n/)
      .filter((line) => /^ {2}[a-z][\w-]*:/.test(line));
    expect(serviceNames).toHaveLength(5);
    const loggingBlocks = compose.match(/^ {4}logging:/gm) ?? [];
    expect(loggingBlocks).toHaveLength(serviceNames.length);
    const limits = compose.match(/max-size: '10m'|max-size: "10m"/g) ?? [];
    expect(limits).toHaveLength(serviceNames.length);
    const files = compose.match(/max-file: '5'|max-file: "5"/g) ?? [];
    expect(files).toHaveLength(serviceNames.length);
  });

  it('release e web passam o commit para o build', () => {
    const args = compose.match(/GIT_SHA: \$\{GIT_SHA:-unknown\}/g) ?? [];
    expect(args).toHaveLength(2);
  });

  it('o Dockerfile grava o commit no fim dos estágios worker e web', () => {
    for (const name of ['worker', 'web']) {
      const lines = stage(name);
      expect(lines.some((line) => /^ARG GIT_SHA(=|\s*$)/.test(line))).toBe(true);
      expect(lines).toContain('ENV SENTRY_RELEASE=$GIT_SHA');
    }
    // Fora do `runtime`, senão o ARG muda a cada commit e refaz a cópia do node_modules.
    expect(stage('runtime').some((line) => line.includes('GIT_SHA'))).toBe(false);
  });

  it('o auto-deploy passa o commit em todo up --build', () => {
    const builds = autoDeploy.split(/\r?\n/).filter((line) => line.includes('up -d --build'));
    expect(builds.length).toBeGreaterThanOrEqual(2);
    for (const line of builds) {
      expect(line).toMatch(
        /^\s*(if\s+)?GIT_SHA="\$\(git rev-parse HEAD\)" \$compose up -d --build/,
      );
    }
  });
});
