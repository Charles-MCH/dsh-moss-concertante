// Run all M0 live probes sequentially (one upstream connection at a time; the test account showed concurrency_limit_exceeded when overlapping).
// Usage: node scripts/probe/run-all.mjs [--skip-slow] [--only p1,p2,...]
// Requires: repo-root .env with MOSS_LIVE_API_KEY (read at runtime only), npm install, and TTS fixtures via make-audio.ps1.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const skipSlow = args.includes('--skip-slow');
const onlyIdx = args.indexOf('--only');
const only = onlyIdx >= 0 ? args[onlyIdx + 1].split(',') : null;
const steps = [
  ['p1', 'p1-attach.mjs', false],
  ['p2', 'p2-session-update.mjs', false],
  ['p2b', 'p2b-tools-limit.mjs', false],
  ['p3', 'p3-media.mjs', false],
  ['p4', 'p4-function-tools.mjs', false],
  ['p5', 'p5-delegation-bridge.mjs', false],
  ['p5b', 'p5b-delegation-boundaries.mjs', false],
  ['p5c', 'p5c-delegation-final-boundary.mjs', false],
  ['p6', 'p6-cancel.mjs', false],
  ['p7', 'p7-reconnect.mjs', true],
  ['p7b', 'p7b-instruction-persistence.mjs', false],
  ['p9', 'p9-other.mjs', false],
  ['p8', 'p8-idle-heartbeat.mjs', true],
];

const audioDir = join(here, 'out', 'audio');
if (!existsSync(join(audioDir, 'p5_task.wav')) || !existsSync(join(audioDir, 'p7_codeword.wav'))) {
  console.error('Missing TTS fixtures in scripts/probe/out/audio. Run: powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/probe/make-audio.ps1');
  process.exit(2);
}
for (const [id, file, slow] of steps) {
  if (only && !only.includes(id)) continue;
  if (slow && skipSlow) { console.log(`\n=== skip ${id} (slow) ===`); continue; }
  console.log(`\n=== run ${id}: ${file} ===`);
  const res = spawnSync(process.execPath, [join(here, file)], { stdio: 'inherit', cwd: join(here, '..', '..') });
  console.log(`=== ${id} exit ${res.status ?? 'signal ' + res.signal} ===`);
  // A single probe failing must not stop the rest of the list.
  await new Promise((r) => setTimeout(r, 1500));
}
