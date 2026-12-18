/**
 * Make untrusted text safe to print to a terminal. The implementation lives
 * in the core redaction module (`src/core/redact.ts`), because redaction must
 * strip terminal control sequences before it runs; it is re-exported here for
 * the layers that format output.
 */
export { sanitizeTerminalText } from "../../core/index.ts";
