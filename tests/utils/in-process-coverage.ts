/**
 * Preload of the coverage ratchet (`scripts/coverage-ratchet.ts`), applied to
 * every per-file test process through `execArgv`.
 *
 * `node --test --experimental-test-coverage` points `NODE_V8_COVERAGE` at one
 * directory, and every process that inherits it writes a full V8 coverage
 * dump there on exit. Each CLI subprocess a test spawns would add a dump of
 * several megabytes that the runner parses and merges, which exhausted the
 * runner's heap. This process has already read the variable at startup, so
 * removing it here keeps this process's coverage and stops it reaching the
 * processes it spawns: only in-process coverage counts.
 */

delete process.env.NODE_V8_COVERAGE;
