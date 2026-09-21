import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(path.join(os.tmpdir(), 'baizhi-dsh-test-'));
try {
  const result = spawnSync(process.execPath, ['--test', 'test/host.test.mjs'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: 'inherit',
    env: { PATH: path.dirname(process.execPath), HOME: home, DSH_HOME: path.join(home, 'dsh'), TMPDIR: home },
  });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
