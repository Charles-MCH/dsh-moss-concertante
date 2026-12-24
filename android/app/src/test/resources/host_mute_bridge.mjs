/**
 * Test-only Host bridge for HostMuteContractIntegrationTest (Android JVM test).
 *
 * Starts the REAL RemoteGateway (src/gateway/server.ts, current working tree) on an
 * ephemeral loopback port with a fake GatewayHostPort, then accepts line commands on stdin:
 *   REPORT              -> prints "MOSS_REPORT <json>" with GET /state + host.mute calls
 *   MUTE_GLOBAL <bool>  -> explicit GLOBAL mute via HTTP POST /control/mute (test setup only)
 *   STOP                -> dispose and exit
 * Nothing here is shipped in the app; it only lets the Android wire code talk to the
 * actual Host per-connection mute implementation.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import process from 'node:process';

const root = process.env.MOSS_REPO_ROOT;
if (!root) throw new Error('MOSS_REPO_ROOT is required');

// Side-effect only: registers the TypeScript resolve hook used by the Host test suite.
await import(pathToFileURL(path.join(root, 'test/helpers/mock-dsh.mjs')).href);
const { RemoteGateway } = await import(pathToFileURL(path.join(root, 'src/gateway/server.ts')).href);

const TOKEN = 'mlg_test_token_android_host_integration_0123456789';
const state = {
  callState: 'attached',
  muteCalls: [],
};

const host = {
  getCallState: () => state.callState,
  sendAudioUp: () => ({ accepted: true }),
  onAudioOut: () => () => {},
  onTranscript: () => () => {},
  onStateChange: () => () => {},
  interrupt: () => {},
  mute: (muted) => {
    state.muteCalls.push(muted === true);
  },
  pendingInteractions: () => [],
  answerInteraction: () => false,
  setCredential: async () => ({}),
  onInteractionResolved: () => () => {},
  onInteractionNew: () => () => {},
  reportGatewayUplinkDiagnostics: () => {},
  reportGatewayMuteState: () => {},
  reportClientDiagnostics: () => {},
};

const gateway = new RemoteGateway({
  port: 0,
  host,
  tokens: {
    async verifyToken(token) {
      return token === TOKEN
        ? { id: 'tok-android-it', tokenHash: 'hash-android-it', label: 'android-integration', createdAt: 1 }
        : undefined;
    },
  },
});
await gateway.start();
const port = gateway.port;
const base = `http://127.0.0.1:${port}`;

async function getState() {
  const response = await fetch(`${base}/state`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  const body = await response.json();
  return {
    httpStatus: response.status,
    state: body.state,
    globalMuted: body.globalMuted === true,
    mutedConnections: body.mutedConnections ?? {},
    muteCalls: state.muteCalls.slice(),
  };
}

async function globalMute(muted) {
  const response = await fetch(`${base}/control/mute`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ muted }),
  });
  const body = await response.text();
  console.log(`MOSS_HTTP status=${response.status} body=${body}`);
}

console.log(`MOSS_HOST_PORT=${port}`);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const command = line.trim();
  try {
    if (command === 'REPORT') {
      console.log(`MOSS_REPORT ${JSON.stringify(await getState())}`);
    } else if (command.startsWith('MUTE_GLOBAL ')) {
      await globalMute(command.split(' ')[1] === 'true');
    } else if (command === 'STOP') {
      rl.close();
      try {
        await gateway.dispose();
      } catch {
        /* ignore */
      }
      process.exit(0);
    }
  } catch (error) {
    console.log(`MOSS_ERROR ${error && error.stack ? error.stack : String(error)}`);
  }
});
