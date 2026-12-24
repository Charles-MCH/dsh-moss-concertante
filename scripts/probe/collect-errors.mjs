// Aggregate error codes / close codes / HTTP statuses observed across saved probe artifacts.
// Reads scripts/probe/out/p*.json (redacted artifacts) and writes out/errors-summary.json.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT_DIR, saveArtifact } from './lib.mjs';

const files = readdirSync(OUT_DIR).filter((f) => /^p\d.*\.json$/.test(f));
const errorCodes = {};
const closeEvents = {};
const httpEvents = {};
const validationErrors = {};
function add(map, key, info) { (map[key] ??= { count: 0, examples: [] }).count++; if (map[key].examples.length < 4) map[key].examples.push(info); }

function walk(node, file, trail = [], seen = new WeakSet()) {
  if (!node || typeof node !== 'object') return;
  if (seen.has(node)) return; seen.add(node);
  if (Array.isArray(node)) { for (const item of node) walk(item, file, trail, seen); return; }
  const action = typeof node.action === 'string' ? node.action : null;
  const data = node.data && typeof node.data === 'object' ? node.data : null;
  const err = data?.error && typeof data.error === 'object' ? data.error : null;
  if (action === 'error' && err?.code) {
    add(errorCodes, err.code, { file, message: err.message ?? null, errorKeys: Object.keys(err), frame: node });
  } else if (action === 'session.updated' && typeof data?.error === 'string' && data.error) {
    add(validationErrors, data.error.slice(0, 120), { file, frame: node });
  }
  // Close events: objects that look like {code:number, reason:string} under a close-ish key or timeline system close.
  if (typeof node.code === 'number' && typeof node.reason === 'string' && (node.t || node.ms !== undefined) && !action) {
    const key = `${node.code}${node.reason ? ` (${node.reason.slice(0, 60)})` : ' (empty reason)'}`;
    add(closeEvents, key, { file, at: node.t ?? null, ms: node.ms ?? null, role: trail.slice(-3).join('.') });
  }
  if (typeof node.httpStatus === 'number' && node.httpStatus !== 101) add(httpEvents, `HTTP ${node.httpStatus}`, { file, message: node.message ?? null });
  if (typeof node.statusCode === 'number' && node.statusCode !== 101) add(httpEvents, `HTTP ${node.statusCode}`, { file, bodyPreview: node.bodyPreview?.slice(0, 200) ?? null });
  for (const [k, v] of Object.entries(node)) walk(v, file, [...trail, k], seen);
}

for (const f of files) {
  try { walk(JSON.parse(readFileSync(join(OUT_DIR, f), 'utf8')), f); } catch (e) { console.log('skip', f, e.message); }
}
const summary = {
  generatedAt: new Date().toISOString(),
  artifactsScanned: files,
  errorCodes, closeEvents, httpEvents, validationErrors,
};
const path = saveArtifact('errors-summary', summary);
console.log('scanned', files.length, 'artifacts →', path);
console.log('\nERROR CODES');
for (const [code, v] of Object.entries(errorCodes)) console.log(`  ${code} ×${v.count}: ${v.examples.map((e) => `${e.file}(${e.message})`).join('; ')}`);
console.log('\nVALIDATION (session.updated.error)');
for (const [code, v] of Object.entries(validationErrors)) console.log(`  ${code} ×${v.count}`);
console.log('\nCLOSE EVENTS');
for (const [code, v] of Object.entries(closeEvents)) console.log(`  ${code} ×${v.count}: ${v.examples.map((e) => `${e.file}[${e.role}]`).join('; ')}`);
console.log('\nHTTP STATUS');
for (const [code, v] of Object.entries(httpEvents)) console.log(`  ${code} ×${v.count}: ${v.examples.map((e) => `${e.file}`).join('; ')}`);
