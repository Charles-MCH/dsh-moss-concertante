/**
 * Narrow dependency-injection ports for the inbound MOSS announcement entry
 * (`moss_announce`).
 *
 * The tool lets an Agent in an owner-whitelisted DSH session hand one short
 * message to the MOSS voice foreground: it is spoken immediately while a call
 * is attached, or queued (24 h TTL, bounded) and replayed when the next call
 * has been configured. This module declares only structural contracts and
 * imports nothing from the rest of the plugin, so service/tool can be tested
 * with fake ports.
 */
export {};
//# sourceMappingURL=ports.js.map