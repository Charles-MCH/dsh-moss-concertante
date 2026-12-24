/**
 * Loopback audio tickets — focused module name.
 *
 * The implementation lives in `server.ts` so that file has no relative
 * runtime imports and stays directly loadable by Node's TypeScript type
 * stripping (existing gateway tests import it without a resolve hook). This
 * module simply re-exports the ticket API for callers that prefer the
 * dedicated name (`src/rpc.ts`, `src/gateway/index.ts`, tests).
 */
export {
  AUDIO_TICKET_TTL_MS,
  AudioTicketStore,
  defaultAudioTicketStore,
  issueAudioTicket,
} from './server.js';
export type { AudioTicketConsumeResult, AudioTicketGrant, AudioTicketStoreOptions } from './server.js';
