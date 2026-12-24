/**
 * Desktop Web store (`client/store.ts`): forced refresh serialization (L6).
 *
 * Regression shape: with a poll read in flight, two concurrent
 * `refresh(true)` calls both attached to the old in-flight promise and each
 * started its own `read()` after it settled, overwriting `inFlight`; an
 * out-of-order response could then publish an older snapshot over a newer one
 * (next 2 s poll corrected it) and cost one extra RPC at worst.
 *
 * Run with: `node --test --test-concurrency=4 test/client-store.test.mjs`
 * (Node's type stripping loads the TypeScript source directly; the resolve
 * hook below maps the client's extensionless sibling import `./pure` to
 * `./pure.ts`, mirroring test/helpers/mock-dsh.mjs for the Host sources.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if ((specifier.startsWith('./') || specifier.startsWith('../'))
        && !/\.[cm]?[jt]sx?$/u.test(specifier)
        && typeof context.parentURL === 'string'
        && context.parentURL.startsWith('file:')) {
        const candidate = new URL(`${specifier}.ts`, context.parentURL);
        if (existsSync(candidate)) return { url: candidate.href, shortCircuit: true, format: 'module-typescript' };
      }
      throw error;
    }
  },
});

const { createVoiceStore } = await import('../client/store.ts');

const okState = (version) => ({ ok: true, value: { state: 'attached', version } });

/** Fake VoiceApi whose `state()` calls stay pending until the test resolves them. */
function createControlledApi() {
  const calls = [];
  return {
    calls,
    state(signal) {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      calls.push({ signal, resolve, reject, promise });
      return promise;
    },
  };
}

async function waitFor(predicate, timeoutMs = 1000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await delay(2);
  }
}

test('store refresh: concurrent forced refreshes coalesce into ONE queued read, never overlap, and publish in order', async () => {
  const api = createControlledApi();
  const store = createVoiceStore(api, { pollMs: 60_000 });
  try {
    // A poll-like read is already running when three forced refreshes arrive
    // (e.g. visibilitychange + two mutation completions).
    const first = store.refresh();
    assert.equal(api.calls.length, 1, 'the first poll starts read #1');
    const forcedA = store.refresh(true);
    const forcedB = store.refresh(true);
    const forcedC = store.refresh(true);
    assert.equal(api.calls.length, 1, 'forced refreshes never start an overlapping read');
    assert.equal(api.calls[0].signal.aborted, false);

    // Read #1 resolves with an OLDER snapshot; exactly one follow-up read is
    // queued for all three forced callers (the old code started one per caller
    // and let them race, publishing whichever response came back last).
    api.calls[0].resolve(okState('v1'));
    await waitFor(() => api.calls.length === 2, 1000, 'the single queued forced read starts after read #1');
    await delay(15);
    assert.equal(api.calls.length, 2, 'three concurrent forced refreshes share exactly one queued read');
    assert.equal(api.calls[1].signal.aborted, false);

    // Read #2 resolves with the newer snapshot; no further read may be pending.
    api.calls[1].resolve(okState('v2'));
    await Promise.all([first, forcedA, forcedB, forcedC]);
    await delay(15);
    assert.equal(api.calls.length, 2, 'no extra/overlapping RPC was issued');
    const snapshot = store.getSnapshot();
    assert.equal(snapshot.phase, 'ready');
    assert.equal(snapshot.state.version, 'v2', 'the newest snapshot is the one that stays published');
    assert.equal(snapshot.transportError, null);
  } finally {
    store.dispose();
  }
});

test('store refresh: a forced refresh during the queued forced read adds exactly one more read after it (no overlap, force always waits for a read that starts later)', async () => {
  const api = createControlledApi();
  const store = createVoiceStore(api, { pollMs: 60_000 });
  try {
    const first = store.refresh();
    const forced1 = store.refresh(true);
    api.calls[0].resolve(okState('v1'));
    await waitFor(() => api.calls.length === 2, 1000, 'queued forced read #2 is running');
    assert.equal(store.getSnapshot().state.version, 'v1');

    // A new force arrives while read #2 is still pending: it must wait for a
    // read that starts AFTER this call, so exactly one more read is serialized.
    const forced2 = store.refresh(true);
    assert.equal(api.calls.length, 2, 'no second read overlaps the running forced read');
    api.calls[1].resolve(okState('v2'));
    await waitFor(() => api.calls.length === 3, 1000, 'forced refresh #2 triggers one follow-up read');
    assert.equal(store.getSnapshot().state.version, 'v2');
    api.calls[2].resolve(okState('v3'));
    await Promise.all([first, forced1, forced2]);
    assert.equal(api.calls.length, 3, 'exactly one follow-up read was added');
    assert.equal(store.getSnapshot().state.version, 'v3');
  } finally {
    store.dispose();
  }
});

test('store refresh: poll semantics unchanged — polls coalesce, changed snapshots publish, unchanged snapshots keep their identity', async () => {
  const api = createControlledApi();
  const store = createVoiceStore(api, { pollMs: 60_000 });
  try {
    const pollA = store.refresh();
    const pollB = store.refresh();
    assert.equal(api.calls.length, 1, 'a poll during a running read coalesces onto it');
    assert.equal(pollA, pollB, 'both poll callers await the same in-flight promise');
    api.calls[0].resolve(okState('v1'));
    await pollA;

    const snapV1 = store.getSnapshot();
    assert.equal(snapV1.phase, 'ready');
    assert.equal(snapV1.state.version, 'v1');
    assert.ok(snapV1.changedAt > 0, 'a changed snapshot publishes changedAt');

    // Next poll: identical state keeps the snapshot identity (React does not re-render).
    const pollC = store.refresh();
    await waitFor(() => api.calls.length === 2, 1000, 'next poll starts a new read after the first finished');
    api.calls[1].resolve(okState('v1'));
    await pollC;
    assert.equal(store.getSnapshot(), snapV1, 'unchanged snapshot keeps its object identity');
    assert.equal(store.getSnapshot().changedAt, snapV1.changedAt);

    // A forced refresh after idle starts its own read and publishes a newer state.
    const forced = store.refresh(true);
    await waitFor(() => api.calls.length === 3, 1000, 'forced refresh after idle starts read #3');
    api.calls[2].resolve(okState('v2'));
    await forced;
    assert.notEqual(store.getSnapshot(), snapV1, 'a changed snapshot publishes a new object');
    assert.equal(store.getSnapshot().state.version, 'v2');
  } finally {
    store.dispose();
  }
});

test('store refresh: dispose aborts the running state RPC, drops a queued forced re-read, and publishes nothing afterwards', async () => {
  const api = createControlledApi();
  const store = createVoiceStore(api, { pollMs: 60_000 });
  const first = store.refresh();
  const forced = store.refresh(true);
  assert.equal(api.calls.length, 1);
  store.dispose();
  assert.equal(api.calls[0].signal.aborted, true, 'dispose aborts the in-flight state RPC');
  api.calls[0].resolve(okState('late'));
  await Promise.all([first, forced]);
  await delay(15);
  assert.equal(api.calls.length, 1, 'no follow-up read starts after dispose');
  assert.equal(store.getSnapshot().phase, 'loading', 'a response arriving after dispose is never published');
});
