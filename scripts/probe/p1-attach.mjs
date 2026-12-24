// P1 — connection & attach: URL query placement of user, memory_scope, delegation shape, session_attached structure.
import { ProbeClient, attach, closeSession, connectWithRetry, saveArtifact, nowIso, SDK_VERSION, PROBE_USER, getConfig } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P1', title: '连接与 attach', sdkVersion: SDK_VERSION, startedAt: nowIso(), modelRequested: cfg.model, url: cfg.url, cases: [] };
const DELAYS = [1000, 2000, 4000, 8000, 15000, 20000, 30000];

async function rawCase(name, { urlOpts = {}, attachFrame = {}, waitMs = 500, note = '' }) {
  const client = new ProbeClient(`P1-${name}`);
  const res = { name, note, startedAt: nowIso(), urlQuery: client.buildUrl(urlOpts), sentAttach: attachFrame };
  console.log(`\n=== P1 ${name} ===`);
  console.log('URL:', res.urlQuery, '| attach:', JSON.stringify(attachFrame));
  try {
    await connectWithRetry(client, urlOpts, { delays: DELAYS, log: (x) => console.log('  connect', JSON.stringify(x)) });
    res.httpUpgradeStatus = client.httpUpgrade?.statusCode;
    const r = await attach(client, attachFrame, 12000);
    res.attachResult = r;
    console.log('  attach result:', JSON.stringify(r).slice(0, 400));
    await client.sleep(waitMs);
    res.extraFrames = client.events.map((e) => ({ ms: e.ms, t: e.t, frame: e.frame }));
    res.closeAck = await closeSession(client, { timeoutMs: 5000 });
    console.log('  session.closed:', JSON.stringify(res.closeAck));
  } catch (e) {
    res.error = { message: e.message, httpStatus: e.httpStatus ?? null };
    console.log('  ERROR:', JSON.stringify(res.error));
    client.terminate();
  }
  res.endedAt = nowIso();
  res.closeInfo = client.closeInfo;
  res.timeline = client.timeline;
  out.cases.push(res);
  return res;
}

try {
  await rawCase('raw_full_user_client', { urlOpts: { user: PROBE_USER }, attachFrame: { memory_scope: 'user', delegation: { type: 'client' } }, note: 'URL 带 user；attach 带 memory_scope:user + delegation:{type:client}' });
  await rawCase('raw_minimal', { urlOpts: { user: PROBE_USER }, attachFrame: {}, note: 'URL 带 user；attach 仅 action' });
  await rawCase('raw_body_user_no_url_user', { urlOpts: { user: null }, attachFrame: { memory_scope: 'user', user: PROBE_USER, delegation: { type: 'client' } }, note: 'URL 不带 user，尝试把 user 放 attach body' });
  await rawCase('raw_delegation_string', { urlOpts: { user: PROBE_USER }, attachFrame: { memory_scope: 'session', delegation: 'client' }, note: 'delegation 传字符串 client 而非 {type:client}' });
  await rawCase('raw_memory_scope_session', { urlOpts: { user: PROBE_USER }, attachFrame: { memory_scope: 'session', delegation: { type: 'client' } }, note: '对照：memory_scope:session + client' });

  // Official SDK connectLive() path (attach frame is built inside the SDK).
  const sdk = { name: 'sdk_connectLive', note: '官方 connectLive({url,apiKey,model,user,sessionId:null,memoryScope:user})', startedAt: nowIso(), frames: [] };
  console.log('\n=== P1 sdk_connectLive ===');
  const { connectLive } = await import('@mossai/mosslive');
  const sdkErrors = [];
  const t0 = Date.now();
  try {
    const live = await connectLive({
      url: cfg.url, apiKey: cfg.apiKey, model: cfg.model, user: PROBE_USER, sessionId: null, memoryScope: 'user',
      connectTimeoutMs: 15000,
      run: async () => 'probe-noop',
      onError: (e) => { sdkErrors.push(e.code); },
    });
    sdk.msToReturn = Date.now() - t0;
    sdk.returned = { sessionId: live.sessionId, bridgeSessionId: live.bridge.sessionId, bridgeClosed: live.bridge.closed, stats: live.bridge.stats };
    console.log('  connectLive returned:', JSON.stringify(sdk.returned), 'in', sdk.msToReturn, 'ms');
    live.socket.on('message', (data, isBin) => { if (!isBin) { try { sdk.frames.push({ ms: Date.now() - t0, frame: JSON.parse(data.toString()) }); } catch {} } });
    live.socket.on('close', (code, reason) => { sdk.closeInfo = { code, reason: reason?.toString?.() ?? '' }; });
    await new Promise((r) => setTimeout(r, 800));
    live.socket.send(JSON.stringify({ action: 'session.close' }));
    await new Promise((r) => setTimeout(r, 1200));
    await live.close();
    sdk.endedAt = nowIso();
    sdk.sdkErrors = sdkErrors;
  } catch (e) {
    sdk.error = { message: e.message, code: e.code ?? null };
    console.log('  SDK ERROR:', JSON.stringify(sdk.error));
  }
  out.cases.push(sdk);
} catch (e) {
  out.fatal = e.message;
  console.log('FATAL', e.message);
}
out.endedAt = nowIso();
out.artifact = saveArtifact('p1-attach', out);
console.log('\nsaved', out.artifact);
process.exit(0);
