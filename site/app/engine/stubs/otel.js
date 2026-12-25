// Stub of server/src/otel.js for the browser engine (build.mjs). OpenTelemetry export is off by default on the server
// (LEEWAY_OTEL unset), and then these three calls do nothing: otelEvalStart returns 0 and the notes return at once.
// The browser engine has no export at all, so they always do nothing.
export const otelEvalStart = () => 0;
export function otelNoteEvaluation() {}
export function otelNoteLedger() {}
