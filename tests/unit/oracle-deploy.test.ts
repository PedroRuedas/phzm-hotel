import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const readIfExists = (path: string) => (existsSync(join(root, path)) ? read(path) : '');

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

describe('backup, restauração e cron da VM Oracle', () => {
  const backup = read('deploy/oracle/backup.sh');
  const restore = readIfExists('deploy/oracle/restore.sh');
  const crontab = readIfExists('deploy/oracle/crontab');
  const vmEnvExample = readIfExists('deploy/oracle/.env.example');

  /** Corpo do `if` do modo `--pre-deploy`, até o primeiro `fi` na coluna zero. */
  function preDeployBranch(): string {
    const lines = backup.split(/\r?\n/);
    const start = lines.findIndex((line) => /^if .*--pre-deploy/.test(line));
    expect(start, 'ramo --pre-deploy').toBeGreaterThanOrEqual(0);
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => /^fi\b/.test(line));
    expect(end, 'fim do ramo --pre-deploy').toBeGreaterThan(0);
    return rest.slice(0, end).join('\n');
  }

  it('o modo --pre-deploy só faz o dump local, sem envio e sem ping', () => {
    const branch = preDeployBranch();
    expect(branch).toMatch(/pg_dump[^\n]*-Fc/);
    expect(branch).toContain('pre-deploy-phzm-');
    expect(branch).not.toMatch(/\brclone\b/);
    expect(branch).not.toMatch(/\bcurl\b/);
  });

  it('a limpeza local cobre os dumps antigos e os cifrados', () => {
    const finds = backup.split(/\r?\n/).filter((line) => /^\s*find\b/.test(line));
    expect(finds.some((line) => line.includes("'phzm-*.sql.gz'"))).toBe(true);
    expect(finds.some((line) => line.includes('*.dump.age'))).toBe(true);
    expect(finds.some((line) => line.includes('pre-deploy-'))).toBe(true);
  });

  it('o backup diário cifra com age, envia ao R2 e pinga o Healthchecks', () => {
    expect(backup).toMatch(/age -r "\$recipient"|age -r "\$BACKUP_AGE_RECIPIENT"/);
    expect(backup).toContain('r2:phzm-backups/daily/');
    expect(backup).toContain('r2:phzm-backups/monthly/');
    expect(backup).toContain('--min-age 30d');
    expect(backup).toContain('--min-age 365d');
    expect(backup).toContain('curl -fsS -m 10 --retry 3');
  });

  it('nenhum script carrega o .env inteiro', () => {
    for (const path of ['backup.sh', 'auto-deploy.sh', 'restore.sh', 'set-secret.sh']) {
      const text = readIfExists(`deploy/oracle/${path}`);
      expect(text, path).not.toMatch(/^\s*(source|\.)\s+.*\.env/m);
    }
    for (const text of [backup, autoDeploy, restore]) {
      expect(text).toMatch(/env_get\(\)/);
    }
  });

  it('o auto-deploy faz o backup pre-deploy e pinga o heartbeat do deploy', () => {
    expect(autoDeploy).toMatch(/bash "\$app\/deploy\/oracle\/backup\.sh" --pre-deploy/);
    expect(autoDeploy).toMatch(/HC_DEPLOY_URL/);
    expect(autoDeploy).toMatch(/\/fail/);
  });

  it('a restauração usa um banco novo e checa a decifração sem a chave no argv', () => {
    expect(restore).toContain('phzm_restore');
    expect(restore).toContain('pg_restore --no-owner');
    expect(restore).toMatch(/gunzip/);
    expect(restore).toMatch(/age -d -i/);
    expect(restore).toMatch(/docker run --rm -i -e PAYMENTS_ENCRYPTION_KEY /);
    expect(restore).not.toMatch(/-e PAYMENTS_ENCRYPTION_KEY=/);
  });

  it('o crontab versionado tem só as linhas do backup e do deploy', () => {
    const lines = crontab
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    expect(lines).toEqual([
      '30 3 * * * bash /opt/phzm/deploy/oracle/backup.sh >> /opt/phzm/backup.log 2>&1',
      '*/5 * * * * bash /opt/phzm/deploy/oracle/auto-deploy.sh >> /opt/phzm/deploy.log 2>&1',
    ]);
  });

  it('o .env.example da VM traz as chaves dos heartbeats, do backup e do ambiente', () => {
    for (const key of ['HC_BACKUP_URL', 'HC_DEPLOY_URL', 'BACKUP_AGE_RECIPIENT', 'APP_ENV']) {
      expect(vmEnvExample).toMatch(new RegExp(`^${key}=`, 'm'));
    }
    expect(vmEnvExample).toMatch(/^APP_ENV=production$/m);
  });
});
