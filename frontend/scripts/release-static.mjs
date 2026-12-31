import { execFileSync } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The operator's publisher owns the live routing, backup and rollback controls.
const infra = process.env.BOING_INFRA_DIR;
if (!infra || !isAbsolute(infra)) throw new Error('Set BOING_INFRA_DIR to the trusted operator checkout.');
const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--publish')) throw new Error('Expected only --publish or no arguments.');
const root = fileURLToPath(new URL('../../', import.meta.url));
execFileSync('python', ['-B', join(infra, 'finance_release.py'), resolve(root), ...args], { stdio: 'inherit' });
