import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const infra = process.env.BOING_INFRA_DIR;
if (!infra || !isAbsolute(infra)) throw new Error('Set BOING_INFRA_DIR to the trusted operator checkout.');
const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--publish')) throw new Error('Expected only --publish or no arguments.');
const root = fileURLToPath(new URL('../', import.meta.url));
execFileSync(process.execPath, [
  join(root, 'node_modules/wrangler/bin/wrangler.js'), 'deploy', '--dry-run',
  '--env', 'production', '--outdir', '.wrangler/online'
], { cwd: root, stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
execFileSync('python', ['-B', join(infra, 'finance_backend.py'), root, ...args], { stdio: 'inherit' });
