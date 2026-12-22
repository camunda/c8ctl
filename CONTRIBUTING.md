# Contributing to c8ctl

This guide covers development setup, testing, project structure, and how to add new commands. For the full architectural reference and coding conventions, see [AGENTS.md](AGENTS.md).

## Development

- **Native TypeScript**: Runs directly with Node.js 22.20+ or 24.5+ (no compilation needed)
- **Development Node version**: Node.js 26 ([.nvmrc](.nvmrc)), which the release tooling needs. On Node 22 or 24, everything except releasing works; `npm ci` warns `EBADENGINE` for the `semantic-release` packages.

### Running the CLI

```bash
# If installed globally
c8ctl <command>
# Or using the alias
c8 <command>

# For local development with Node.js 22.20+ or 24.5+ (native TypeScript)
node src/index.ts <command>

# Testing with npm link (requires build first)
npm run build
npm link
c8ctl <command>
```

**Note**: The build step is only required for publishing or using `npm link`. Development uses native TypeScript execution via `node src/index.ts`.

### Project structure

```shell
c8ctl/
├── src/
│   ├── index.ts              # CLI entry point
│   ├── logger.ts             # Output handling
│   ├── config.ts             # Configuration management
│   ├── client.ts             # SDK client factory
│   └── commands/             # Command handlers
│       └── ...
├── tests/
│   ├── unit/                 # Unit tests
│   ├── integration/          # Integration tests
│   └── fixtures/             # Test fixtures
├── package.json
├── tsconfig.json
└── README.md
```

### Core components

- **Logger** (`src/core/logger.ts`): Handles output in text or JSON mode
- **Config** (`src/core/config.ts`): Manages profiles, session state, and credential resolution
- **Client** (`src/core/client.ts`): Factory for creating Camunda 8 SDK clients
- **Commands** (`src/commands/`): Domain-specific command handlers

## Testing

### Run the tests

`npm test` runs the whole unit suite (same as `npm run test:unit`):

```bash
npm test
```

The whole suite is hours of file time, so it is optional locally and only worth it on a host with many free cores; CI's parallel shards run it on every PR. Before a push, run the fast gate: `npm run build`, `npm run typecheck`, `npx biome check`, `npm run check:architecture`, and the unit test files for the changed code and its direct callers:

```bash
node --experimental-strip-types scripts/run-unit-tests.ts tests/unit/<file>.test.ts [...]
```

To stress test-process startup and readiness deadlines, run the full unit suite with 64 test files in parallel:

```bash
npm run test:unit:stress
```

### Run integration tests

Integration tests mutate the cluster they run against (deployments, instances, suspensions, batch operations), so they are opt-in and need a **disposable** Camunda 8 cluster at `http://localhost:8080`.

1. Start a throwaway local Camunda 8 instance (for example, using `c8ctl cluster start`)
2. Run: `C8CTL_INTEGRATION=1 CAMUNDA_BASE_URL=http://localhost:8080/v2 npm run test:integration`

Without `C8CTL_INTEGRATION` the command skips with a message (exit 0). With `C8CTL_INTEGRATION=1` and a missing, invalid or non-`http://localhost:8080` `CAMUNDA_BASE_URL` it fails with an error (exit 1). It never falls back to whatever listens on localhost:8080.

## Adding new commands

1. Declare the command in `COMMAND_REGISTRY` in `src/framework/command-registry.ts` (flags, resources, help text)
2. Write the handler with `defineCommand()` in `src/commands/`
3. Register it in `COMMAND_DISPATCH` in `src/command-dispatch.ts`
4. Add tests in `tests/unit/` and `tests/integration/`
5. Document it in the relevant page under [`docs/`](docs/) (the single source of truth for user docs, synced to camunda-docs)

Help text and shell completions are auto-derived from `COMMAND_REGISTRY` — no manual help updates needed.

For detailed architecture, handler shape, TypeScript conventions, and refactoring discipline, see [AGENTS.md](AGENTS.md).
