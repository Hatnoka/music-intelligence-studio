import { spawnSync } from 'node:child_process';

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('Usage: node scripts/run-demo-env.mjs <bin> [...args]');
  process.exit(1);
}

const env = { ...process.env };
env.NEXT_PUBLIC_DEMO_MODE = 'true';
// Never allow a local API URL to leak into a Public Demo build or preview.
delete env.NEXT_PUBLIC_API_URL;

const isWin = process.platform === 'win32';
const bin = isWin ? 'cmd.exe' : 'pnpm';
const spawnArgs = isWin
  ? ['/d', '/s', '/c', 'pnpm', 'exec', command, ...args]
  : ['exec', command, ...args];

const result = spawnSync(bin, spawnArgs, {
  stdio: 'inherit',
  env,
  shell: false,
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
