// P2b — find the exact tools-count limit (between 128 accepted and 256 rejected in P2) and check count vs payload-size.
import { ProbeClient, attach, closeSession, connectWithRetry, saveArtifact, nowIso, SDK_VERSION, getConfig, redact } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P2b', title: 'tools 数量上限精确定位', sdkVersion: SDK_VERSION, startedAt: nowIso(), steps: [] };
const DELAYS = [1500, 2500, 4000, 8000, 15000, 20000, 30000];
const client = new ProbeClient('P2b');

function makeTools(n, { descPad = 0, namePad = 0 } = {}) {
  return Array.from({ length: n }, (_, i) => ({
    type: 'function',
    name: `t${i}${'x'.repeat(namePad)}`,
    description: `probe ${i}${'d'.repeat(descPad)}`,
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
  }));
}

async function sendTools(label, tools, note = '') {
  const frames = []; let closed = null;
  const off = client.onFrame((item) => {
    if (item._close) { closed = { code: item.code, reason: item.reason }; return; }
    if (item._binary) return;
    frames.push({ ms: item.ms, t: item.t, frame: redact(item.frame, cfg.apiKey) });
  });
  const started = client.elapsed();
  const bytes = Buffer.byteLength(JSON.stringify({ action: 'session.update', session: { tools } }));
  client.sendJson({ action: 'session.update', session: { tools } }, `P2b:${label}`);
  while (client.elapsed() - started < 4000 && !closed) {
    if (frames.some((f) => ['session.updated', 'error'].includes(f.frame.action))) break;
    await client.sleep(20);
  }
  off();
  const err = frames.find((f) => f.frame.action === 'error') ?? null;
  const upd = frames.find((f) => f.frame.action === 'session.updated') ?? null;
  const accepted = !!upd && !upd.frame?.data?.error;
  const rec = { label, note, count: tools.length, requestBytes: bytes, accepted, elapsedMs: client.elapsed() - started, received: frames.map((f) => ({ ms: f.ms, frame: f.frame })) };
  if (err) rec.error = err.frame?.data?.error ?? null;
  if (closed) rec.closed = closed;
  out.steps.push(rec);
  console.log(`[${label}] count=${tools.length} bytes=${bytes} -> ${accepted ? 'accepted' : 'rejected'} (${rec.elapsedMs}ms) toolsEcho=${upd?.frame?.data?.tools?.length ?? '-'} ${err ? JSON.stringify(err.frame.data.error) : ''}`);
  return { accepted, rec };
}

try {
  await connectWithRetry(client, {}, { delays: DELAYS, log: (x) => console.log('connect', JSON.stringify(x)) });
  const a = await attach(client, { memory_scope: 'session' }, 12000);
  out.attachResult = a.frame ?? a;
  if (a.frame?.action !== 'session_attached') throw new Error('attach failed');
  // Binary search: lo accepted (128), hi rejected (256).
  let lo = { n: 128, accepted: true }, hi = { n: 256, accepted: false };
  let probes = [[128, true], [256, false]];
  const probe = async (n) => {
    const { accepted } = await sendTools(`count_${n}`, makeTools(n), 'binary-search');
    if (accepted) lo = { n, accepted: true }; else hi = { n, accepted: false };
    probes.push([n, accepted]);
    return accepted;
  };
  // verify known edges first on this fresh session
  if (!(await probe(128))) throw new Error('128 unexpectedly rejected');
  if (await probe(256)) throw new Error('256 unexpectedly accepted');
  while (hi.n - lo.n > 1) {
    const mid = Math.floor((lo.n + hi.n) / 2);
    await probe(mid);
  }
  out.boundary = { maxAccepted: lo.n, minRejected: hi.n };
  console.log('BOUNDARY:', JSON.stringify(out.boundary));
  // Hypothesis checks around the boundary.
  if (lo.n > 0) {
    const big = makeTools(lo.n, { descPad: 1500 });
    await sendTools(`count_${lo.n}_with_1500char_descriptions`, big, '若载荷大小是限制则应被拒；若仅数量限制应被接受');
    const bigger = makeTools(lo.n, { descPad: 8000 });
    await sendTools(`count_${lo.n}_with_8000char_descriptions`, bigger, '更大载荷对照');
  }
  await sendTools(`count_${hi.n}_short_names`, makeTools(hi.n, { descPad: 0 }), '最小载荷超界数量对照'); // names t0.., tiny descriptions
  // reset
  await sendTools('reset_tools_0', [], '清空 tools');
  out.finalCloseAck = await closeSession(client, { timeoutMs: 5000 });
  out.closeInfo = client.closeInfo;
} catch (e) {
  out.fatal = { message: e.message, httpStatus: e.httpStatus ?? null };
  console.log('FATAL', JSON.stringify(out.fatal));
  client.terminate();
}
out.timeline = client.timeline;
out.endedAt = nowIso();
out.artifact = saveArtifact('p2b-tools-limit', out);
console.log('saved', out.artifact);
process.exit(0);
