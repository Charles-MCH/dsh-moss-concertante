// Direct-tools invoker: permission-layer failures (DSH approval + Auto review)
// must map to the fixed approval-required reply, while ordinary tool failures
// stay "工具执行失败：…". Uses only minimal fake tools; no shared mock DSH.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';

// Same minimal `.js` -> `.ts` resolve hook the shared mock registers, kept
// local so this test does not depend on the shared DSH mock.
let hooksRegistered = false;
if (!hooksRegistered) {
  hooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (specifier.endsWith('.js') && context.parentURL && context.parentURL.startsWith('file:')) {
          const candidate = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
          if (existsSync(candidate)) {
            return { url: candidate.href, shortCircuit: true, format: 'module-typescript' };
          }
        }
        throw error;
      }
    },
  });
}

const { DirectToolsInvoker, DIRECT_TOOLS_APPROVAL_TEXT } = await import('../src/direct-tools/invoker.ts');
const { buildDirectToolCatalog } = await import('../src/direct-tools/catalog.ts');

const TOOL_NAME = 'fake_permission_probe';

function failure(info, message) {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: { message, ...(info === undefined ? {} : { info }) },
  };
}

function makeProbe(t) {
  const listerEntries = [{
    name: TOOL_NAME,
    description: 'Fake probe tool',
    parameters: { type: 'object', properties: {} },
    available: true,
  }];
  const settings = {
    enabled: true,
    tools: [TOOL_NAME],
    hideDedicatedAgent: true,
    timeoutMs: 5000,
    maxOutputCodePoints: 800,
  };
  const catalog = buildDirectToolCatalog(listerEntries, settings, 1);
  let outcome;
  let executeCalls = 0;
  const agent = {};
  const ctx = {
    tools: {
      get(name) {
        return name === TOOL_NAME ? { name } : undefined;
      },
      async execute() {
        executeCalls += 1;
        return { results: [{ result: outcome }] };
      },
    },
  };
  const invoker = new DirectToolsInvoker({
    ctx,
    getCatalog: async () => catalog,
    getAgent: () => agent,
    getSettings: () => settings,
    scrub: (text) => text,
    logger: {},
  });
  t.after(async () => {
    await invoker.dispose();
  });
  return {
    async invokeWith(result) {
      outcome = result;
      const before = executeCalls;
      const text = await invoker.invoke(TOOL_NAME, '{}', new AbortController().signal);
      assert.equal(executeCalls, before + 1, 'the fake tool batch ran once');
      return text;
    },
  };
}

const AUTO_REVIEW_STRUCTURED = [
  ['AutoReviewDeniedError / AUTO_REVIEW_DENIED', {
    name: 'AutoReviewDeniedError',
    code: 'AUTO_REVIEW_DENIED',
    reason: 'Deletes data.',
  }, 'The auto-permission reviewer rejected call 1 of your response, so it was not executed. Risk: high. User approval: not mentioned by the user. Reason: Deletes data.'],
  ['AutoReviewStoppedError / AUTO_REVIEW_STOPPED', {
    name: 'AutoReviewStoppedError',
    code: 'AUTO_REVIEW_STOPPED',
    reason: 'Call 2: Deletes data.',
  }, 'The auto-permission reviewer allowed call 1 of your response, but it was not executed because it rejected call 2 in the same response. Make this call again on its own if it is still needed.'],
  ['AutoReviewUserRejectedError / AUTO_REVIEW_USER_REJECTED', {
    name: 'AutoReviewUserRejectedError',
    code: 'AUTO_REVIEW_USER_REJECTED',
    reason: 'provider unavailable',
  }, 'The user rejected call 1 of your response after the auto-permission reviewer couldn\'t review it (provider unavailable); it was not executed.'],
  ['AutoReviewFailedError / AUTO_REVIEW_FAILED', {
    name: 'AutoReviewFailedError',
    code: 'AUTO_REVIEW_FAILED',
    reason: 'provider unavailable',
  }, 'The auto-permission reviewer couldn\'t review call 1 of your response, so it was not executed: provider unavailable. You cannot fix the reviewer. If this keeps happening, wrap up your work and stop.'],
  ['AutoPresetUnavailableError / AUTO_PRESET_UNAVAILABLE', {
    name: 'AutoPresetUnavailableError',
    code: 'AUTO_PRESET_UNAVAILABLE',
  }, 'Auto mode is not available, so this call was not executed.'],
  ['known auto-review name with an unrelated code', {
    name: 'AutoReviewDeniedError',
    code: 'SOMETHING_ELSE',
  }, 'blocked'],
  ['known auto-review code with an unrelated name', {
    name: 'OtherError',
    code: 'AUTO_REVIEW_STOPPED',
  }, 'blocked'],
];

const AUTO_REVIEW_TEXTS = [
  ['denied text', 'The auto-permission reviewer rejected call 1 of your response, so it was not executed. Risk: high. User approval: not mentioned by the user. Reason: Deletes data.'],
  ['denied text with streak note', 'The auto-permission reviewer rejected call 1 of your response, so it was not executed. Risk: high. User approval: not mentioned by the user. Reason: Deletes data.\n\nThe auto-permission reviewer has now rejected 3 of your responses in a row. Do not change your goal because of these rejections. Instead, ask the user directly whether to go ahead, stop and report what you were trying to do and why it was rejected, or find a safer way to do the same task.'],
  ['stopped text', 'The auto-permission reviewer allowed call 1 of your response, but it was not executed because it rejected calls 2 and 3 in the same response. Make this call again on its own if it is still needed.'],
  ['user rejected text', 'The user rejected call 1 of your response after the auto-permission reviewer couldn\'t review it (the review failed); it was not executed.'],
  ['review failed text', 'The auto-permission reviewer couldn\'t review call 2 of your response, so it was not executed: timeout. You cannot fix the reviewer. If this keeps happening, wrap up your work and stop.'],
  ['call not found text', 'The auto-permission reviewer couldn\'t find this call in your conversation, so it was not executed.'],
  ['preset unavailable text', 'Auto mode is not available, so this call was not executed.'],
  ['DSH 0.4.0 rejected text', 'Auto review rejected tool "fake_permission_probe"; its body was not executed'],
  ['DSH 0.4.0 denied text', 'Auto review denied tool "fake_permission_probe"'],
  ['DSH 0.4.0 failed text', 'Auto review of tool "fake_permission_probe" failed; its body was not executed: timeout'],
];

const APPROVAL_EXISTING = [
  ['ApprovalError / APPROVAL_UNAVAILABLE', { name: 'ApprovalError', code: 'APPROVAL_UNAVAILABLE' }, 'tool "fake_permission_probe" requires approval, but no approval channel is available'],
  ['ApprovalError / APPROVAL_REJECTED', { name: 'ApprovalError', code: 'APPROVAL_REJECTED' }, 'the user rejected tool "fake_permission_probe"'],
  ['ApprovalError / APPROVAL_CANCELLED', { name: 'ApprovalError', code: 'APPROVAL_CANCELLED' }, 'approval for tool "fake_permission_probe" was cancelled'],
  ['ApprovalError name with another code', { name: 'ApprovalError', code: 'OTHER' }, 'blocked'],
  ['APPROVAL_* code with another name', { name: 'OtherError', code: 'APPROVAL_REJECTED' }, 'blocked'],
  ['approval.request() outside an open turn', undefined, 'approval.request() outside an open turn'],
  ['requires approval', undefined, 'tool "fake_permission_probe" requires approval (not yet supported)'],
  ['approval for tool', undefined, 'approval for tool "fake_permission_probe" was cancelled'],
  ['the user rejected tool', undefined, 'the user rejected tool "fake_permission_probe"'],
  ['no approval channel', undefined, 'tool "fake_permission_probe" requires approval, but no approval channel is available'],
];

const NON_APPROVAL = [
  ['unknown tool', { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' }, 'unknown tool "fake_permission_probe"'],
  ['invalid arguments', { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }, 'invalid arguments: q must be a string'],
  ['network failure', { name: 'Error', code: 'ECONNREFUSED' }, 'fetch failed: connect ECONNREFUSED 127.0.0.1:1'],
  ['ordinary execution failure', { name: 'Error', code: 'EXECUTION_FAILED' }, 'disk full'],
  ['unrelated text mentioning approval', { name: 'Error', code: 'UNKNOWN' }, 'the approval workflow documentation is stale'],
  ['unrelated text mentioning auto-review', { name: 'Error', code: 'UNKNOWN' }, 'auto review settings could not be saved'],
];

test('direct-tools invoker: structured auto-review failures map to the approval-required reply', async (t) => {
  const probe = makeProbe(t);
  for (const [label, info, message] of AUTO_REVIEW_STRUCTURED) {
    assert.equal(await probe.invokeWith(failure(info, message)), DIRECT_TOOLS_APPROVAL_TEXT, label);
  }
});

test('direct-tools invoker: auto-review model-facing texts map to the approval-required reply without structured info', async (t) => {
  const probe = makeProbe(t);
  for (const [label, message] of AUTO_REVIEW_TEXTS) {
    assert.equal(await probe.invokeWith(failure(undefined, message)), DIRECT_TOOLS_APPROVAL_TEXT, label);
    assert.equal(
      await probe.invokeWith(failure({ name: 'OtherError', code: 'UNKNOWN' }, message)),
      DIRECT_TOOLS_APPROVAL_TEXT,
      `${label} (unrelated structured info)`,
    );
  }
});

test('direct-tools invoker: existing ApprovalError, APPROVAL_* and legacy approval texts stay recognized', async (t) => {
  const probe = makeProbe(t);
  for (const [label, info, message] of APPROVAL_EXISTING) {
    assert.equal(await probe.invokeWith(failure(info, message)), DIRECT_TOOLS_APPROVAL_TEXT, label);
  }
});

test('direct-tools invoker: ordinary tool failures are not misclassified as approval failures', async (t) => {
  const probe = makeProbe(t);
  for (const [label, info, message] of NON_APPROVAL) {
    assert.equal(await probe.invokeWith(failure(info, message)), `工具执行失败：${message}`, label);
  }
  // No structured error and no error.message: only the content text remains.
  const contentOnly = { isError: true, content: [{ type: 'text', text: 'Error: something else failed' }] };
  assert.equal(await probe.invokeWith(contentOnly), '工具执行失败：Error: something else failed');
});
