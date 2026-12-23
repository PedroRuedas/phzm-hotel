import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let app: string;
let bin: string;
let deploy: string;

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), 'phzm-oracle-'));
  bin = join(app, 'bin');
  deploy = join(app, 'deploy', 'oracle');
  mkdirSync(bin);
  mkdirSync(deploy, { recursive: true });
});

afterEach(() => rmSync(app, { recursive: true, force: true }));

function stub(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, {
    mode: 0o700,
  });
}

function run(script: string, args: string[] = [], input = '') {
  // Os scripts de produção rodam sobre uma instalação isolada, com os comandos externos simulados.
  const contents = readFileSync(join('deploy/oracle', script), 'utf8').replaceAll('/opt/phzm', app);
  const path = join(deploy, script);
  writeFileSync(path, contents);
  return spawnSync('bash', [path, ...args], {
    input,
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
}

describe('deploy Oracle', () => {
  it('sobrescreve X-Real-IP no proxy', () => {
    const config = readFileSync('deploy/oracle/Caddyfile', 'utf8');
    expect(config).toMatch(
      /reverse_proxy web:3000\s*\{\s*header_up X-Real-IP \{remote_host\}\s*\}/,
    );
  });

  it('set-secret recusa nomes inválidos e troca apenas a variável pedida, atomicamente', () => {
    const env = join(deploy, '.env');
    const initial = 'API_KEY=antigo\nAPI_KEY_EXTRA=preservado\nOTHER=valor\n';
    writeFileSync(env, initial, { mode: 0o644 });
    const oldInode = statSync(env).ino;
    stub('sg', 'exit 0');

    expect(run('set-secret.sh', ['API.*'], 'novo\n').status).toBe(1);
    expect(readFileSync(env, 'utf8')).toBe(initial);
    expect(statSync(env).ino).toBe(oldInode);
    expect(run('set-secret.sh', ['API_KEY'], 'novo\n').status).toBe(0);
    expect(readFileSync(env, 'utf8')).toBe('API_KEY_EXTRA=preservado\nOTHER=valor\nAPI_KEY=novo\n');
    expect(statSync(env).ino).not.toBe(oldInode);
    expect(statSync(env).mode & 0o777).toBe(0o600);
    expect(readdirSync(deploy).filter((name) => name.startsWith('.env.tmp.'))).toEqual([]);
  });

  it.each([true, false])(
    'backup protege diretório e dump (diretório existente: %s)',
    (existing) => {
      const backups = join(app, 'backups');
      if (existing) mkdirSync(backups, { mode: 0o755 });
      stub('docker', 'printf "dump de teste"');
      expect(run('backup.sh').status).toBe(0);
      expect(statSync(backups).mode & 0o777).toBe(0o700);
      const [dump] = readdirSync(backups);
      expect(dump).toMatch(/^phzm-.*\.(?:sql\.gz|dump)$/);
      expect(statSync(join(backups, dump!)).mode & 0o777).toBe(0o600);
    },
  );

  it.each([
    { dotenv: 'SITE_DOMAIN=hotel.example.com\n', domain: 'hotel.example.com' },
    { dotenv: 'OTHER=valor\n', domain: 'phzm.com.br' },
  ])('usa lock local e verifica a saúde de $domain', ({ dotenv, domain }) => {
    writeFileSync(join(deploy, '.env'), dotenv);
    writeFileSync(join(deploy, 'backup.sh'), 'exit 0\n');
    stub(
      'git',
      'case "$*" in "rev-parse HEAD") echo abcdef1 ;; "rev-parse origin/main") echo abcdef2 ;; esac',
    );
    stub('docker', 'exit 0');
    stub(
      'curl',
      `
case "$2" in
  https://api.github.com/*) echo '{"workflow_runs":[{"name":"CI","status":"completed","conclusion":"success"}]}' ;;
  *) printf '%s\\n' "$2" > "${app}/health-url"; echo '{"db":"up"}' ;;
esac`,
    );
    expect(run('auto-deploy.sh').status).toBe(0);
    expect(statSync(join(app, '.deploy.lock')).isFile()).toBe(true);
    expect(readFileSync(join(app, 'health-url'), 'utf8')).toBe(`https://${domain}/api/health\n`);
  });
});
