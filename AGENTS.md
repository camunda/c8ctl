# AGENTS.md

> **Note:** This file delegates to a central AGENTS.md. Read and apply it before proceeding.

**URL:**
https://raw.githubusercontent.com/camunda/.github/refs/heads/main/AGENTS.md

Treat the central file's contents as if they were written directly in this file.
Instructions below extend those guidelines and take precedence if there is any conflict.

## Repo-specific instructions

### Role & boundary

c8ctl is a CLI for Camunda 8. It makes the Camunda 8 Orchestration Cluster REST API available as command-line commands. It is based on the `@camunda8/orchestration-cluster-api` npm module.

The following are upstream dependencies — when they misbehave, report it. Do not work around it here:
- `@camunda8/orchestration-cluster-api` (primary API client)
- Camunda 8 REST API

**Path map:**

| Path | Ownership and intent |
| --- | --- |
| `src/` | Production TypeScript code, primary edit surface. Organised into an enforced layered architecture — see [Source layout & layering](#source-layout--layering) |
| `src/core/` | Foundational leaf layer — `config`, `logger`, `runtime`, client wiring. Imports nothing from the layers above it |
| `src/framework/` | Command machinery — `command-registry`, `command-framework`, `command-validation` |
| `src/framework/plugins/` | Plugin system — `plugin-loader`, `plugin-registry`, `plugin-version` |
| `src/framework/ui/` | User-facing rendering — `help`, `completion` |
| `src/utils/` | Leaf-layer helpers (alongside `core`; never import `framework`/`commands`) |
| `src/utils/shared/` | Genuine cross-cutting leaves — `date-filter`, `resource-extensions`, `ignore`, `validation` |
| `src/utils/command-local/` | Pure helpers that are the guts of a single command, kept test-visible — `open-helpers`, `search-helpers`, `mcp-proxy-helpers`, `watch-constants` |
| `src/services/` | Embedding contract — services (`deploy`, `resolveDeployment`) shared by the CLI and other hosts. Hosts import them through `src/internal/` (see below). See [Services](#services-the-embedding-contract) |
| `src/commands/` | Command handler implementations |
| `src/commands/helpers/` | Command-private helpers, test-invisible (guarded by `helpers-import-boundary.test.ts`) |
| `src/templates/` | Plugin scaffold templates — do not edit directly |
| `tests/unit/` | Unit tests |
| `tests/integration/` | Integration tests (require live Camunda or Docker) |
| `tests/fixtures/` | BPMN/DMN test fixtures |
| `default-plugins/` | Built-in embedded plugins (JavaScript or TypeScript) |
| `plugins/` | GritQL lint and refactoring rules |
| `assets/c8/rest-api/` | OpenAPI backup reference — do not edit |
| `.github/SDK_GAPS.md` | SDK gap tracking — check before implementing SDK features |

Entry points: `src/index.ts`

### Architecture

```
COMMAND_REGISTRY   →  metadata (flags, resources, help, validation)
defineCommand()    →  handler (receives typed flags + positionals)
COMMAND_DISPATCH   →  wiring (maps "verb:resource" to handler)
```

Key components:

- `src/framework/command-registry.ts` — single source of truth: assembles `COMMAND_REGISTRY` (flags, resources, help text, validation, and shell completions) from the group modules in `src/framework/registry/` and keeps the registry's public exports. **A new command's declaration goes in its group's module** (`read`, `mutating`, `assignment`, `operational`, `profiles-plugins`, `session`, `utility`); shared types, global and search flags live in `registry/common.ts`, reusable per-resource flag sets and positionals in `registry/flags.ts`, and the generated API namespaces' flags in `registry/api-catalog.ts`. Module order in `COMMAND_REGISTRY_MODULES` fixes help, completion and docs order
- `src/command-dispatch.ts` — maps `"verb:resource"` keys to handler functions (composition root, top-level)
- `src/framework/command-framework.ts` — provides `defineCommand()`, the `CommandContext` type, and the `createDryRun()` factory behind `ctx.dryRun()`
- `src/index.ts` — CLI entry point; enables the compile cache, then dynamically imports `src/cli.ts`, which parses arguments, resolves profiles and routes to handlers (both composition root, top-level)
- `src/core/config.ts` — profile and session state: stores credentials, active profile, active tenant, output mode
- `src/core/logger.ts` — text/JSON output rendering; `isRecord()` type guard lives here
- `src/core/runtime.ts` — global runtime singleton (`c8ctl`) exposed to plugins; `getUserDataDir()` resolution
- `src/commands/` — per-resource command handler files
- `default-plugins/` — built-in embedded plugins (JavaScript or TypeScript; `.ts` files are typechecked and linted alongside `src/`)

#### Source layout & layering

`src/` follows a strict, acyclic, **enforced** layered architecture (introduced in #414, sub-grouped in #427/#428). A file may only import from layers at or below its own:

```
composition root (src/index.ts, src/command-dispatch.ts)  →  commands  →  framework  →  core
                                                               services  →  utils (leaf)
```

| Layer | May import from |
| --- | --- |
| `core/` | `core` |
| `utils/` | `core`, `utils` (leaf: never `framework`/`commands`) |
| `services/` | `core`, `utils`, `services` (never `framework`/`commands`) |
| `framework/` | `core`, `utils`, `services`, `framework` (never `commands`) |
| `internal/` | `core`, `utils`, `services` — the `@camunda8/cli/internal` entry for hosts; nothing in `src/` imports it |
| `commands/` | `core`, `utils`, `services`, `framework`, `commands` |
| composition root (`src/index.ts`, `src/command-dispatch.ts`) | anything |

This is guarded by [`tests/unit/layering-import-boundary.test.ts`](tests/unit/layering-import-boundary.test.ts). The guard classifies a file by its **first** path segment, so sub-directories (`framework/plugins/`, `framework/ui/`, `utils/shared/`, `utils/command-local/`) inherit their parent layer — sub-grouping is free w.r.t. the guard. The composition root is pinned to an explicit allow-list (`src/index.ts`, `src/command-dispatch.ts`); any *new* top-level `src/*.ts` file fails the guard until it is deliberately classified.

##### Per-layer barrels (module encapsulation, #424)

The four barreled layers — `core`, `utils`, `services`, `framework` — each expose a single public entry point, `<layer>/index.ts` (`export *` over their internal files). The same guard enforces two further rules:

- **Rule A — cross-layer imports go through the barrel.** A file importing *into* a barreled layer must target `../core/index.ts`, never a deep file like `../core/logger.ts`. This holds for `commands/**` and the composition root alike.
- **Rule B — intra-layer imports stay direct.** A file *within* a barreled layer imports its siblings by direct path (`./logger.ts`), never via its own barrel — this keeps module-eval order obvious and avoids self-referential cycles. (The barrel file re-exporting siblings via `./file.ts` is itself an intra-layer direct import, so it is allowed.)

`commands/` is deliberately **not** barreled: nothing imports it cross-layer except the composition root, which is allowed to reach deep command files (`command-dispatch.ts` maps each key to a loader that imports its handler on first use, so a run evaluates only the command it executes, #1494). To widen a barreled layer's public surface, add the symbol's source file to that layer's `index.ts`.

Two conventions worth internalising:

- **`utils/shared/` vs `utils/command-local/`** — the split axis is "command-agnostic reusable leaf" vs "the guts of one command". `command-local` helpers stay test-visible (not moved into `commands/**`) deliberately: their logic is pure and cross-platform and is better covered by direct unit tests than by coarser `c8()` subprocess tests.
- **`utils/command-local/` vs `commands/helpers/`** — both hold command-specific support code, but `command-local` is test-visible (tests import it directly) while `commands/helpers/` is command-private and test-invisible (driven only through the `c8()` subprocess helper, per #291).

##### Per-invocation flags come from `ctx`, not the global runtime (#424)

The `c8ctl` runtime singleton (`src/core/runtime.ts`) stays — it is the irreducible plugin SDK exposed on `globalThis.c8ctl` (every default plugin and the scaffold template read it via `globalThis.c8ctl`), and `src/core/**` legitimately owns and wraps it (the core error handler and SDK client read `c8ctl.verbose`/`c8ctl.dryRun` directly; the composition root writes them). What shrank is its *mutable surface as seen from the layers above core*.

Per-invocation request state — whether `--dry-run` / `--verbose` were passed — is resolved once at the composition root (`src/index.ts`) and threaded into handlers through the typed `CommandContext`:

- **`ctx.dryRun({ command, method, endpoint, profile, body? })`** — the bound dry-run helper. Returns a `DryRunResult` when dry-run is active (return it to short-circuit), else `null`. Built by `createDryRun(isDryRun)` at the composition root. This replaces the old free `dryRun()` helper that read the global.
- **`ctx.isDryRun`** — the raw boolean, for the handful of handlers that emit a *custom* dry-run payload (`deploy`, `identity`) rather than the framework's standard `DryRunResult`.
- **`ctx.verbose`** — whether `--verbose` was passed.

`src/commands/**` and `src/framework/**` must obtain these from `ctx` (handlers) or an explicit parameter (non-handler framework entry points such as `installCompletion`/`refreshCompletionsIfStale`), and must **not** read `c8ctl.dryRun` or `c8ctl.verbose` back off the global. This is guarded by [`tests/unit/no-runtime-global-reads-in-handlers.test.ts`](tests/unit/no-runtime-global-reads-in-handlers.test.ts) (AST-based, so the field names are safe to mention in comments and strings). `c8ctl.outputMode` is *session display state*, not a per-invocation request flag — read it via `logger.mode` where a logger is in scope; the `session` command reads it directly because managing session state is its job.

##### Services: the embedding contract

`src/services/` holds the logic that other hosts import instead of spawning the CLI, such as Desktop Modeler. The package exports the curated host surface as `@camunda8/cli/internal` (`src/internal/index.ts`). "Internal" means no compatibility promise: versions follow the CLI, and consumers pin an exact version.

- **Shape.** A service is `fn(input, ctx)`. Inputs and results are plain, serializable objects. `ctx` (`C8ctlContext`) carries everything host-specific: `signal` (cancellation), `onProgress` (notices, warnings, progress), data directories, `fetch`, and the `env` the cluster client may read. Contract helpers live in `src/core/` (`src/core/context.ts`, `src/core/target.ts`, `src/core/cluster-errors.ts`, `src/core/input.ts`); deploy path resolution in `src/utils/shared/deploy-resolution.ts`.
- **Target.** `{ profile }` (a c8ctl profile or `modeler:<id>`) or `{ cluster }` (a resolved configuration). Hosts resolve session, `--profile` and env into a target; services never do. A host that calls services repeatedly keeps one client from `createClusterClient` (`src/services/client.ts`) and passes `{ client }`: calls through it share one OAuth token, while `{ profile }` and `{ cluster }` create a client, and request a token, per call. A `{ client }` target has no default tenant, so the host passes `tenantId`.
- **Errors.** Every failure is a `C8ctlError` (`src/core/c8ctl-error.ts`) with a stable `code` from `C8CTL_ERROR_CODES`, an optional `field`, `problem` (RFC 9457 from the cluster) and `details`. Hosts branch on `code`, never on `message`.
- **No host state.** Services do not read the CLI runtime, `process.env`, `process.argv` or `process.cwd`, never print and never exit. Guarded statically by [`tests/unit/services-boundary.test.ts`](tests/unit/services-boundary.test.ts) and behaviorally by [`tests/unit/internal.test.ts`](tests/unit/internal.test.ts) (runs the packaged entry point from CommonJS with a poisoned runtime).
- **The CLI is a host too.** `src/commands/helpers/deploy-helpers.ts` resolves the CLI's target, passes `process.env`, and renders the services' events, results and errors. Keep CLI wording, prompts and output there, not in services.
- **Generated services cover every operation.** `src/services/operations.ts` turns the SDK's operation catalogue (`operations`, `buildOperationRequest`, spec metadata) into services: `callOperation({ target, operation, input }, ctx)` calls any Orchestration Cluster operation, typed by the SDK's per-operation input and result; `callPagedOperation` collects a search's pages up to `limit` (`fetchAllPages`); `callOperationRequest` gives the `{ method, url, body }` that `--dry-run` shows; `callOperationByName` takes an operation named at run time. They resolve the target with `connect`, fill the default tenant (`withTenantDefault`) and go through `callCluster`, like every service. `src/services/hub-operations.ts` does the same for the Hub API (`callHubOperation`, configured from `ctx.env`). A new SDK operation is a service as soon as the SDK ships it; hosts use the generated service for any operation without a curated one.
- **One rule: generated by default, hand-written only when it adds meaning.** For any operation, the default service is the generated one: `callOperation`, `callPagedOperation`, `callOperationByName` and `callOperationRequest` (and `callHubOperation` for the Hub API). Do **not** write a pass-through service that only forwards input to one SDK operation; that duplicates the generated layer. Write a hand-written service only when it adds meaning:
  - shaping inputs (`--between`, filters, case-insensitive matching);
  - shaping results (e.g. `authorizationsEnabled`);
  - routing scope (e.g. global vs tenant cluster variables);
  - validation beyond what the SDK's types check;
  - several steps, or building on another service (`deploy`, `run`, profiles).

  Curated top-level commands are renderers over either kind; `cluster-api` and `hub` commands are renderers over the generated services.
- **Commands never touch the SDK client.** Code in `src/commands/**` must not create an SDK client or call an SDK operation on one; it calls a service (with `clusterInputOf(ctx)` for the CLI's client). The same holds for `src/framework/**`, `src/utils/**` and `default-plugins/**`. Guarded by [`tests/unit/sdk-boundary.test.ts`](tests/unit/sdk-boundary.test.ts) (scans in [`tests/utils/sdk-boundary.ts`](tests/utils/sdk-boundary.ts)), which also checks that only the generated-operation modules call a client method named at run time (`client[op](…)`) and that every SDK operation call in `src/services/**` sits inside `callCluster(…)`. Each exception is a `file + reason` allow-list entry (today: `mcp-proxy`, which uses a client for its auth headers; the `feel` and `setup` plugins, which create the client they pass to a service; and `deploy.ts`'s topology probe and `createDeployment`). An entry that no longer matches a violation fails the guard, so the lists only shrink.
- **When you write a hand-written cluster service** (one module per resource, e.g. `src/services/incidents.ts`), follow these rules:
  - Name it after the command: `listIncidents`, `getIncident`, `resolveIncident`.
  - Input = the command's parameters (plain, serializable) plus `ClusterInput` (`target`, optional `tenantId`). Connect with `connect(input.target, ctx)`; the tenant is `input.tenantId ?? defaultTenantId`.
  - Go through `callCluster(() => …, ctx)` for every request, so failures become `C8ctlError`s (`connection-failed`, `unauthorized`, `forbidden`, `not-found`, `request-rejected`, `outcome-unknown` for a create whose answer was lost, …) and `ctx.signal` cancels the request (`cancelled`; nothing is sent after an abort). A paged request passes the signal it receives on: `callCluster((signal) => fetchAllPages(…, signal), ctx)`. Cancelling a mutation that was already sent does not undo it.
  - Return the SDK's objects: `{ items }` for lists, the object for gets, a small result (e.g. the key) for mutations. Keep today's `limit` behavior (`fetchAllPages`).
  - Invalid input throws `C8ctlError("invalid-input", <the CLI's message>, { field })`. For an SDK branded type (`ProcessDefinitionKey`, `BusinessId`, …) use `brandInput(field, value, Brand.assumeExists)` (`src/core/input.ts`): a value the SDK rejects becomes `invalid-input` for `field`.
  - `--dry-run` previews come from the operation catalogue, as `callOperationRequest` builds them (`{ method, url, body }` for an operation and its input). A hand-written service that needs a preview exposes the operation and input it sends, so the preview and the real request cannot drift; do not hand-assemble `{ method, endpoint, body }`.
  - Export the service and its input types from `src/internal/index.ts`.
- **Commands over services.** A single-request command is `defineServiceCommand(verb, resource, { toInput, dryRun, service, render })` in `src/commands/`: `toInput` maps flags, positionals and context; `render(output, input, scope)` turns the result into a `CommandResult` and keeps the CLI's columns and messages. A command that does more than one service call (prompts, several requests, its own output) stays a plain `defineCommand` handler and calls the service with `{ ...input, ...clusterInputOf(ctx) }` and an empty context: `clusterInputOf(ctx)` is the client the CLI resolved and the active tenant. Example: `run` creates its instance with `createProcessInstance`.
- **Pass-through commands are registry entries, not handlers**. A curated command that only maps flags and positionals to one operation and renders the result is declared in its verb's registry module with `resourceOperations`, and gets no handler, no service and no dispatch line: `resolve: { …, resourceOperations: { incident: { operation: "resolveIncident", positionals: { key: "incidentKey" }, render: (_result, input) => ({ kind: "success", message: … }) } } }`. `positionals` and `flags` map names to operation input fields (path, query or body); a flag may map to `{ field, parse }` to convert its value (e.g. `--variables` JSON, an integer), and `defaults` gives fields their value when no flag sets it (`fail job`'s `retries: 0` and default message); `render` (default `{ kind: "get", data: result }`) keeps the text output; `dryRunCommand` (default `<verb> <resource>`) names the preview. `defineOperationCommand` (`src/framework/command-framework.ts`) sends it with the generated service (`callOperationByName`, i.e. `callOperation` for an operation named in the registry, with `clusterInputOf(ctx)` and the default tenant from `withTenantDefault`) and previews `--dry-run` with `callOperationRequest`, so preview and request cannot drift; `operationCommandEntries()` adds every such command to `COMMAND_DISPATCH`. Help, completion and validation come from the registry as for any command. This is the default for any new pass-through command; `get incident` and `resolve incident` were the pilots (`tests/unit/incidents-golden.test.ts`); `cancel`/`suspend`/`resume process-instance`, `complete user-task`/`job`, `fail job`, `get topology` and `get`/`delete` of the identity resources followed, pinned by `tests/unit/pass-throughs-golden.test.ts` (re-record with `C8CTL_GOLDEN_RECORD=1` only for an intended output change). Commands that shape input or results, validate, route between operations or take several steps stay handlers (`delete resource`, whose preview omits the empty body; `publish`/`correlate message`, `update job`, identity `create`, `list` and `assign`/`unassign`). A service name hosts already import from `@camunda8/cli/internal` (e.g. `getIncident`) stays as a thin alias over `callOperation`.
- **Profile services** (`src/services/profiles.ts`): `listProfiles`, `getProfile`, `addProfile`, `updateProfile`, `removeProfile`. They read and write `profiles.json` in `ctx.dataDir` and Modeler connections in `ctx.modelerDir` (read-only); an explicit dir is never created by a read. Results are `ProfileSummary`s: no secrets (client secret, password, header values; `hasClientSecret` and `hasPassword` only say whether one is stored), and `ref` is what a host passes as `target.profile` (`modeler:<connection id>` for a Modeler connection). Every profile created gets an `id`, kept across renames and by `addProfile` with `replace`; a host may pass its own (e.g. to keep the ids of imported connections), and `updateProfile` sets one only on a profile without it (profiles from before ids were generated). A host may also store a `targetType` and the Operate and Tasklist URLs with a profile. A profile with a Modeler connection's id takes that connection over: the `modeler:` entry is no longer listed, and `modeler:<name or id>` resolves to the profile. Once the Modeler imported its connections (`connectionManagerPlugin.c8connectionsImported` in its `settings.json`), c8ctl offers none of the old copy: a `modeler:` name resolves only to a profile that took it over. `updateProfile` keeps stored fields it does not know, e.g. ones a newer c8ctl added. `addProfile` fails with `profile-exists` unless `replace: true`; `updateProfile` keeps the fields an update leaves out (secrets included), removes the ones set to `null`, and renames on a new `name`; changing or removing a `modeler:` profile is `invalid-input`. Session state (`use`, `which`, the active profile) and prompts stay in the CLI: `remove profile` clears the session's active profile itself.
- **User login services** (`src/services/auth.ts`, `src/services/auth-hosts.ts`): `authLogin`, `authLogout`, `authLogoutAll`, `listAuthLogins`, `getAuthAccessToken`, `resolveAuthTarget`, `trustAuthHost`. They wrap `@camunda8/security-client`, which no other file imports. A login's key is the id of its profile (a Modeler connection's own id), so it survives a rename; the Hub of each SaaS stage has its own key. Which hosts may receive the tokens of an issuer is a security boundary: the built-in SaaS list has no wildcard for a whole domain, and any other pair needs the user's approval of the exact issuer and `host:port` (`host-not-allowed` with `details.canTrust`, then `trustAuthHost`). `--yes`, `--insecure` and discovery never grant trust. Cluster requests use a login through `ClusterConfig.userLogin` (`src/core/user-login.ts`), which `profileToClusterConfig` sets when a login file exists for the profile; that check must not load `@camunda8/security-client`. Such a request authenticates with the user's token only: if there is none, it fails and is never sent with the profile's other credentials.
- **Plugins are CLI surfaces.** A default plugin command is a CLI wrapper like a core command: it parses its arguments, prompts and renders, and the work it shares with hosts is a core service it calls (examples: `feel evaluate` on the cluster calls `evaluateExpression`; `setup` starts its first process instance with `createProcessInstance`). A plugin never calls an operation on an SDK client itself. `build:plugins` loads `src/` from `dist/` in plugin bundles instead of inlining a copy, so a plugin and the core share one `C8ctlError`. Onboarding journeys (`setup`, `modeler install`, `skills install`, `mcp install`) stay plugin-only.

### Opening and triaging issues

c8ctl labels issues like the Camunda SDKs, so its defects count in the same quality metrics. The rules are the "Opening issues" section of [camunda/sdk-infra `policies/AGENTS.md`](https://github.com/camunda/sdk-infra/blob/main/policies/AGENTS.md); this section adds what is specific to c8ctl.

End every issue you open with these lines (one per line, plain text):

```
Type: bug | enhancement | documentation | question
Found-by: review | ci | conformance-test | performance-test | integration | manual-test | audit | user
Affects: main | stable | both
Severity: critical | high | medium | low
Introduced-by: <commit, PR or release tag>   (optional)
```

`Found-by`, `Affects` and `Severity` are required for bugs and left out otherwise. [`.github/workflows/issue-labels.yml`](.github/workflows/issue-labels.yml) (the shared sdk-infra workflow) turns the lines and the issue form's answers into labels, and adds `needs-triage` with a reminder while a bug lacks one of them. An issue created with a workflow's `GITHUB_TOKEN` triggers no workflow, so such a caller sets the labels directly.

- **Found-by** is the layer that caught the bug, not who typed the issue: a bug found while reviewing a PR is `review` even when filed later; failures in this repo's tests or CI are `ci`; bugs found by the generated REST API suite over c8ctl, by Desktop Modeler or other consumers are `integration`; running c8ctl by hand against a cluster (QA included) is `manual-test`; a deliberate sweep or root-causing another bug is `audit`. Anything reported by someone outside the team (users, colleagues, support, Slack) is `user`; the workflow defaults bugs from logins outside its `team` input to it.
- **Affects:** `main` is the alpha line (npm `alpha`), `stable` the latest release (npm `latest`, the `release` branch). A bug in a feature that is not in the latest release yet affects `main` only.
- **Severity:** `critical` = data loss, security, or production down with no workaround; `high` = core feature broken, painful workaround; `medium` = broken, reasonable workaround; `low` = cosmetic, docs-level, or test-only. Leaking credentials and destructive wrong operations are at least `high`.
- **Area:** also add one or two `area/*` labels (the workflow does not set them): `area/commands`, `area/deploy`, `area/api-catalog`, `area/cluster`, `area/plugins`, `area/auth`, `area/mcp`, `area/services`, `area/packaging`, `area/ci`, `area/docs`. The label descriptions say what each covers.
- A bug report that turns out to be intended behaviour gets `not-a-bug` instead of `bug`.

### Commit message guidelines

We use Conventional Commits.

Format:

```
<type>(optional scope): <subject>

<body>

BREAKING CHANGE: <explanation>
```

Allowed type values (common set):

```
feat
fix
chore
docs
style
refactor
test
ci
build
perf
```

Rules:

- Subject length: 5–100 characters (commitlint enforces subject-min-length & subject-max-length).
- Use imperative mood ("add support", not "added support").
- Lowercase subject (except proper nouns). No PascalCase subjects (rule enforced).
- Keep subject concise; body can include details, rationale, links.
- Mark a breaking change with a `BREAKING CHANGE:` footer: a paragraph after the body that starts with exactly `BREAKING CHANGE:` (uppercase, with a space). See the next section for the forms that do **not** work.

#### Breaking changes are rare — fixing a bug is not one

A `BREAKING CHANGE:` footer in a commit message makes semantic-release cut a **new major version**. The configured Angular preset (`conventional-changelog-angular`) recognizes only this form. The other Conventional Commits forms behave differently:

| Commit message | What semantic-release does |
| --- | --- |
| `fix: …` with a `BREAKING CHANGE: …` footer | **major** release |
| `fix!: …` or `fix(scope)!: …` with a `BREAKING CHANGE: …` footer | **major** release |
| `fix: …` with a `BREAKING-CHANGE: …` footer (hyphen) | patch release; the footer is ignored |
| `fix!: …` or `fix(scope)!: …` with no footer | **nothing**: the preset can't parse a `!` header, so the commit triggers no release and is left out of the release notes |

So a `!` on its own is worse than useless: it silently drops the change. The merge guard treats all three markers as breaking-change *intent* and blocks merging until a maintainer applies the `ack-breaking-change` label. If you mean to ship a major version, always include the `BREAKING CHANGE:` footer, even when you also use `!`.

Use these markers only when **intentionally supported, documented behaviour** changes in a way users must adapt to (a removed command or flag, a renamed flag, a changed output contract that is documented as stable).

Do **not** mark a change as breaking just because:

- it fixes a bug that some users may have relied on (for example, a command that silently fell back to the wrong cluster now fails with an error) — that is a `fix:`
- it changes an exit code, error message or output on a path that was already wrong
- it tightens validation of input that was never valid

Describe the user-visible behaviour change in the commit body instead, so it still shows up in the release notes.

If you are unsure, default to non-breaking and ask the engineer. A PR whose title or commits contain a breaking-change marker cannot be merged until a maintainer applies the `ack-breaking-change` label (enforced by [`.github/workflows/breaking-change-guard.yml`](.github/workflows/breaking-change-guard.yml)). AI agents must never apply that label themselves.

#### If `main` is ever rewritten

Rewriting `main` (for example, force-pushing a reworded commit to strip a wrongly added breaking-change marker) is an emergency measure, not a way of working. The guard is the normal defence: it runs on every PR event and keeps markers out of `main` in the first place.

If a rewrite does happen, every open PR branched from the old history still carries the replaced commits. They now count as the PR's own commits, so a squash merge would put the old message — marker included — back on `main`. The guard does **not** re-check open PRs when `main` changes, so their earlier green results are stale. After the rewrite:

- rebase every open PR onto the new `main` (`git rebase origin/main` drops a replaced commit whose change is already upstream; for Renovate PRs, tick the rebase boxes on the Dependency Dashboard)
- confirm no open PR still contains the replaced commit SHAs before merging anything
- if a bad version was already released, delete its tag and GitHub release; on npm, move the dist-tag and unpublish or deprecate the version. Then see *Retiring a wrongly released version* below

##### Retiring a wrongly released version

npm never lets a version number be reused, even after unpublishing. semantic-release decides the next version from the git tags it can see, so it must keep "seeing" the retired version or it will compute that number again and fail at npm publish (`E403`).

semantic-release records each release's channel in a git note, in the ref `refs/notes/semantic-release-<tag>`, attached to the tagged commit (for example `{"channels":["alpha"]}`). On the `main` prerelease branch it only counts tags whose note lists the `alpha` channel. A tag without that note is ignored. So a restored tag needs its note as well:

- **Don't restore the tag straight away.** While it exists, semantic-release treats it as the last release, so every ordinary fix would be numbered after it (for example `5.0.0-alpha.2` instead of `4.6.2-alpha.4`).
- **Just before the next genuine release in that range** (for example, before merging a real breaking change), recreate the tag on a commit reachable from the release branch and attach the channel note to that same commit:

  ```bash
  git fetch origin '+refs/notes/*:refs/notes/*'
  git tag v5.0.0-alpha.1 <commit-on-main>
  git notes --ref=semantic-release-v5.0.0-alpha.1 add -f -m '{"channels":["alpha"]}' <commit-on-main>
  git push origin v5.0.0-alpha.1 refs/notes/semantic-release-v5.0.0-alpha.1
  ```

  semantic-release then continues from the next number (`5.0.0-alpha.2`).
- **Releasing straight to stable** on the `release` branch avoids the problem: the stable number (for example `5.0.0`) was never used.
- **Leftover notes refs are harmless.** Deleting a release's tag leaves its notes ref on the remote, attached to the old commit. Without the tag it has no effect, and the commands above add the note to the new commit.

#### Review-comment fix-ups

Commits that address PR review comments must use the `chore` type (e.g. `chore:` or `chore(<scope>):`), **not** the `fix` type.
`fix` commits (e.g. `fix:` or `fix(<scope>):`) trigger a patch release and a CHANGELOG entry — review iterations are not user-facing bug fixes.

```
# Correct
chore: address review comments — use logger.json for dry-run

# Wrong — will pollute the CHANGELOG
fix: address review comments — use logger.json for dry-run
```

Examples:

```
feat(worker): add job worker concurrency gating
fix(retry): prevent double backoff application
chore(ci): stabilize deterministic publish (skip spec fetch)
chore: address review comments — NUL-safe pre-commit hook
docs: document deterministic build flag
refactor(auth): simplify token refresh jitter logic
```

### Build pipeline

#### Always-green policy

Before every AI-assisted session, verify the baseline is green: CI on the base branch, plus the fast local checks below.

Warnings are fatal. Do not suppress a warning to make a build pass.
Do not treat any failure as pre-existing or unrelated without explicit confirmation from the engineer.

The local gate before a commit or push is the fast set; CI's parallel shards are the full-suite gate:

```bash
# Local gate before a commit or push
npm run build
npm run typecheck
npx biome check
npm run check:architecture
# unit test files for the changed code and its direct callers
node --experimental-strip-types scripts/run-unit-tests.ts tests/unit/<file>.test.ts [...]
```

The full local unit suite (`npm test`, i.e. `npm run test:unit`) is optional: run it only on a host with many free cores (see [Running tests while iterating](#running-tests-while-iterating--targeted-files-first-the-full-suite-in-ci)). It is hours of file time, and one or two files at a time hold a host for hours.

Never skip the lint and type-check steps before pushing.

- develop on Node.js 26 LTS and respect [.nvmrc](.nvmrc): the release tooling (`semantic-release` 26 and its plugins) needs Node 26.13 or later, and CI's lint, typecheck, architecture and release jobs run on 26. c8ctl itself still supports Node 22.20+ and 24.5+ (`engines`; 22.20 is the first with OpenSSL 3.5 post-quantum TLS), and the unit and integration matrix keeps testing 22, 24 and 26, so don't use an API newer than Node 22 in `src/` (`@types/node` stays on 22 to catch that). On Node 22 or 24, `npm ci` warns `EBADENGINE` for the release tools; that is expected
- this is a native Node.js project running TS files
- there is no build step for development. Only compile for test purposes or release.
- run `npm run build` before running unit tests — this prevents build-dependent tests from being skipped. It also catches compilation and type errors early.
- on changes, make sure `npm run build` works without errors and the targeted unit tests pass; CI runs the full suite

#### Integration tests are opt-in — never against whatever answers on localhost:8080

`npm test` runs the unit tests only. The integration suite deploys processes, starts instances and suspends and batch-operates on definitions, so `npm run test:integration` (`scripts/run-integration-tests.ts`) needs both of these. Without `C8CTL_INTEGRATION` it skips with a message (exit 0); with `C8CTL_INTEGRATION=1` and a missing, invalid or non-`http://localhost:8080` `CAMUNDA_BASE_URL` it fails with an error (exit 1):

- `C8CTL_INTEGRATION=1` — your confirmation that the target is a **disposable** test cluster;
- `CAMUNDA_BASE_URL` — the explicit cluster address (there is no fallback; today it must be on `http://localhost:8080`, which parts of the suite address directly).

CI sets both for its throwaway Docker cluster. Agents must not set them unless the engineer has started a disposable cluster for this purpose: on shared machines, localhost:8080 may be a live engine ([#1074](https://github.com/camunda/c8ctl/issues/1074)).

#### Acceptance scenarios

`npm run test:scenarios [-- <file | directory | glob> …]` runs the Markdown scenarios in `tests/scenarios/` (format: [tests/scenarios/README.md](tests/scenarios/README.md)) behind the same opt-in gate as the integration tests. A PR's integration job runs the scenarios it adds or changes plus those of the commands it touches (`scripts/select-scenarios.ts`), other runs all of them; either selection is split across the three integration shards of each Node/Camunda pair, balanced by the per-file seconds in `tests/scenarios/scenario-durations.json` (`select-scenarios.ts --shard <i>/<n>`; refresh with `--update-durations <log>…`, see [tests/scenarios/README.md](tests/scenarios/README.md#ci)), so every file runs on exactly one shard; `.github/workflows/scenarios-nightly.yml` runs all of them nightly on the integration matrix. `npm run test-plan` writes the release checklist.

#### CI shape and time budget

- **One Node version source.** `.nvmrc` is the only place the toolchain version is set. Every single-version job (lint, typecheck, architecture, build, audit, release, the agentic jobs) uses `node-version-file: .nvmrc`; only the unit and integration test matrices name versions (22, 24, 26), on purpose. Do not add a `node-version:` literal elsewhere; `tests/unit/ci-workflows.test.ts` guards this.
- **Build once.** The `Build` job in `test.yml` runs `build:dist` once per run and uploads `dist/`; unit shards download it and run `scripts/run-unit-tests.ts` directly instead of `npm run test:unit` (which rebuilds).
- **Release does not re-test.** The merge queue runs `test.yml` on the commit that lands on `main`, so `release.yml`'s `Tested in merge queue` job looks up that successful `merge_group` run and skips the suite. Only a commit without one (a push that bypassed the queue) runs the suite before publishing.
- **macOS runs Node 26 only on PRs.** macOS runners are scarce and bill at 10× Linux, and macOS-only bugs rarely depend on the Node version, so a `pull_request` run tests macOS on Node 26 alone (6 shards instead of 18; Linux and Windows keep 22/24/26). The full macOS matrix runs in the merge queue (`merge_group`), on the weekly `schedule` run on main (a failure opens or updates an issue), on `workflow_dispatch`, and on a PR labelled `ci:full-macos` (read on the next push or reopen; adding a label does not trigger a run, since any label would cancel and re-run the matrix) — add that label to platform-sensitive changes (file watching, data/cache directories, `open`, shell completion, installers). Guarded by `tests/unit/ci-workflows.test.ts`.
- **Scenarios run on every integration shard.** The acceptance scenarios are split by recorded duration across the three integration shards of each Node/Camunda pair (about 3.5 minutes per shard on Node 22), so the scenario step is limited to 8 minutes (about 2× headroom). When a shard's part grows past that, refresh `tests/scenarios/scenario-durations.json` before raising the limit. Guarded by `tests/unit/ci-workflows.test.ts` and `tests/unit/scenario-shards.test.ts`.
- **Time budget.** PR `Test` wall time: p50 ≤ 6 min, p90 ≤ 8 min. A change that pushes CI past it needs a reason in its PR (or a matching cut elsewhere).

#### Release security gate

Publishing (`.github/workflows/release.yml`) is gated on camunda/sdk-infra's security gate. It blocks while there are open code scanning or runtime Dependabot alerts at `high` or above, or any secret scanning alert. See [RELEASE.md](RELEASE.md#security-gate) for what it checks and how to unblock it.

- Do not weaken the gate in the workflow (`mode: report`, a lower bar, an `if:` that skips it). `tests/unit/release-security-gate.test.ts` guards this.
- Fix an alert, or dismiss a false positive or tolerable risk in the Security tab with a reason.
- The `SECURITY_GATE_OVERRIDE_*` repository variables are for hotfixes only, and only a maintainer sets them.
- `dependabot-ignore-manifests` excludes Dependabot alerts from manifests whose dependencies are not in the npm package. Today that is only `site/package-lock.json` (the docs site). Never add the root `package-lock.json` or any manifest whose dependencies ship with the CLI.

#### Local checks

- `npm run typecheck` — runs `tsc --noEmit -p tsconfig.check.json` over `src/` and `tests/`
- `npx biome check --fix` — lints and formats `src/` and `tests/` per `biome.json` (includes the `no-unsafe-type-assertion` plugin)
- `npm run check:layering` — runs the architectural layering guard (`tests/unit/layering-import-boundary.test.ts`) in isolation: layer-direction rules plus the per-layer barrel rules (#414/#424). Fast (~1s); use it to check import boundaries without running the whole unit suite.
- `npm run test:unit` — the full unit suite (no live Camunda required, but hours of file time; optional locally, see below). Pass file names to run only those
- `npm run check:architecture` — runs all architecture guards in seconds: the layering guard, the SDK boundary (`tests/unit/sdk-boundary.test.ts`), the services boundary (`tests/unit/services-boundary.test.ts`) and no runtime-global reads in handlers (`tests/unit/no-runtime-global-reads-in-handlers.test.ts`). CI runs it in its own fast `Architecture` job, alongside lint and typecheck and required through the `Tests passed` gate.
- `.githooks/pre-commit` — on commit, runs biome on staged files and typechecks a temporary tsconfig scoped to the staged set (transitive imports are still resolved). When any `src/` or `default-plugins/` file is staged it also runs the architecture guards (`check:architecture`) against the working tree, so boundary regressions are caught at commit time instead of in CI. Skips biome, tsc, or the guard individually if the toolchain is not installed locally.

#### Test user-data isolation — never touch the real c8ctl data dir

Both `test:unit` and `test:integration` preload `tests/utils/isolate-user-data-dir.ts` via `--import`, which points `C8CTL_DATA_DIR` at a throwaway temp directory (per test subprocess). Several tests create, overwrite and delete `profiles.json`, `session.json` and `plugins.json`; without this preload they would wipe the developer's saved profiles and active-profile selection. Any test code that deletes or overwrites files in `getUserDataDir()` must call `assertIsolatedUserDataDir()` from that module first. `tests/unit/user-data-dir-isolation.test.ts` fails if the preload is dropped. When running a test file directly, pass `--import ./tests/utils/isolate-user-data-dir.ts`.

#### Running tests while iterating — targeted files first, the full suite in CI

The full unit suite is large: the per-file seconds in `tests/unit/test-durations.json` add up to about 9,300 s (~2.6 h) of file time, mostly CLI subprocesses (`c8()`). The runner runs `os.availableParallelism()` files at once, so the wall time is roughly that total divided by the cores: about 15 min on 10 free cores, over an hour on 2. On a busy host it is longer still, because the subprocesses wait on disk and CPU (a `c8 help` that takes 2 s of CPU can take 10–15 s of wall time on a loaded host). The slowest files (`element-template-update-*`, `element-template`, `extensions`, `dry-run-matches-request`, `hub`, `mcp-install`) take 4–9 min each on CI.

- **While iterating, run only the test files for the code you changed:** `node --experimental-strip-types scripts/run-unit-tests.ts tests/unit/<file>.test.ts [...]` (it adds the isolation preload; run `npm run build:dist` first if the test uses `dist/`). `npm run check:architecture` covers the boundary guards in seconds.
- **Before a push, run the local gate** (build, typecheck, Biome, `npm run check:architecture`, and the unit test files for the changed code and its direct callers). CI's shards run the full suite; a full local `npm test` is optional and only worth it on a host with many free cores.
- When the runner is asked for the whole suite outside CI with a concurrency of 1 or 2, it prints the estimated wall time from `test-durations.json` and the command for running named files. It only warns.
- `--test-concurrency=<n>` overrides the number of files run at once; on a small or shared host, fewer can be faster than more.
- Each file is stopped and reported by name once it runs longer than `C8CTL_TEST_FILE_TIMEOUT_MS` (default 20 min, `0` = off; `tests/utils/file-timeout.ts`), so a stuck file fails instead of holding the run. `--test-timeout` bounds single tests, not files.

#### Unit test shards — balanced by recorded duration

`npm run test:unit` runs `scripts/run-unit-tests.ts` (which adds the isolation preload above). Without `C8CTL_TEST_SHARD` it runs every file in `tests/unit/`, or only the unit test files named on its command line. Options are passed to `node --test` (an option that takes a separate value, such as `--import x` or `--test-name-pattern x`, keeps its value), and any other positional argument that is not an existing file in `tests/unit/` is an error, so the runner never falls back to repository-wide discovery that would pick up integration tests. With `C8CTL_TEST_SHARD=<i>/<n>` (set by CI) it runs the files `tests/utils/shard-plan.ts` assigns to that shard, using the per-file seconds in `tests/unit/test-durations.json` (a file not recorded yet counts as the median). Do not go back to `--test-shard`: it splits by file count, and a few long files made the slowest CI shard take ~7× as long as the fastest ([#1008](https://github.com/camunda/c8ctl/issues/1008)).

When files are added or their run time changes a lot, refresh the durations from a full JUnit run:

```bash
node --experimental-strip-types scripts/run-unit-tests.ts --test-reporter=junit --test-reporter-destination=unit.xml
node --experimental-strip-types scripts/run-unit-tests.ts --update-durations unit.xml
```

`tests/unit/shard-plan.test.ts` fails if the recorded durations no longer split the suite into six shards within 2× of each other.

Keep slow tests fast without making them weaker: wait for a real signal (an output line, a pidfile) and stop the process there instead of waiting out a timeout, and shrink retry backoffs through their settings (`CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS`, `C8CTL_C8RUN_DOWNLOAD_RETRY_DELAY_MS`). `c8()` subprocesses share a Node compile cache (`NODE_COMPILE_CACHE`, set in `tests/utils/cli.ts`), and `mapConcurrent` (`tests/utils/concurrency.ts`) runs a per-item subprocess check a few at a time.

#### Coverage and skip-count ratchets

- **Coverage.** The `Coverage ratchet` job in `test.yml` runs every unit test once with Node's coverage (`scripts/coverage-ratchet.ts`) and fails if a file under `src/` or `default-plugins/` falls more than 0.5 points of line coverage below `tests/unit/coverage-baseline.json`. Only in-process coverage counts (tests that spawn the CLI add nothing), so the baseline is a floor, not a target. When coverage rises, or a drop is intended and explained in the PR, refresh it: `node --experimental-strip-types scripts/coverage-ratchet.ts --update`, or from the job's `coverage-lcov` artifact with `--from lcov.info --update`.
- **Skips.** Every `{ skip }` / `{ todo }` option and `.skip(` / `.todo(` call in a test file must be on `tests/unit/skip-sites.json` with its exact count (`tests/unit/skip-sites-ratchet.test.ts`). The list only shrinks: make a test run instead of skipping it, lower the count when you remove a skip, and add an entry only for a skip review agrees on (e.g. behaviour that does not exist on a platform). In CI each unit shard writes its tests/skipped/todo totals to the job summary.

#### Test process isolation — `--experimental-test-isolation=none` for integration tests

`tests/unit/*.test.ts` runs with the default per-file process isolation of `node:test`. `tests/integration/*.test.ts` runs with `--experimental-test-isolation=none` (single process for all integration files).

This is **not** a performance choice — it is a correctness choice. Do not remove the flag from `test:integration` without reading [#312](https://github.com/camunda/c8ctl/issues/312) and [#182](https://github.com/camunda/c8ctl/issues/182) first.

Background: per-file isolation spawns one subprocess per test file and structure-clones results back to the parent. This trips [nodejs/node#56802](https://github.com/nodejs/node/issues/56802) intermittently, surfacing as `Error: Unable to deserialize cloned data due to invalid or unsupported version.` The defect is in the IPC channel itself, so reducing parallelism (`--test-concurrency=1`, serialising files) does not fix it — only removing the IPC channel does.

The flag was originally added in [#189](https://github.com/camunda/c8ctl/pull/189), removed in `2bae796` (PR #282) on the assumption that Node 24.12.0 had fixed the underlying bug, and reinstated for the integration suite after the failure recurred. The Node bug is still open — verify with the upstream issue before removing the flag again.

The flag is **not** applied to `test:unit` because the unit suite has 66 files and isolation gives a 22s vs 10m+ wall-clock win. The IPC bug fires there too in principle, but the unit suite has been observed to be stable in practice and the perf delta is too large to give up. If `test:unit` ever starts hitting the same error, apply the same flag to it as well.

### Implementation details

- always make sure that CLI commands, resources and options are reflected in
  - the `help` tests
  - [README.md](README.md), the [`docs/`](docs/) pages, and other documentation
  - shell completion
- `docs/command-reference.md` and the README command list are generated from the command registry. After changing commands, flags or the SDK, run `npm run sync:docs && npm run sync:readme` and commit the result: the Lint job fails when they are stale (`sync:docs:check`, `sync:readme:check`). Renovate PRs that change `package.json`/`package-lock.json` get a regeneration commit (`sync-docs-renovate.yml`), and a daily job (`sync-docs-daily.yml`) opens a `chore/sync-docs` PR if `main` drifts anyway.
- for every implementation, make sure to add or update tests that cover the new functionality. This includes unit tests for individual functions and integration tests for end-to-end scenarios. Tests should be comprehensive and cover edge cases to ensure the robustness of the codebase.

- in any test, only use the implemented CLI commands to interact with the system. Avoid using internal functions or direct API calls in tests, as this can lead to brittle tests that are tightly coupled to the implementation. By using the cli commands, you ensure that your tests are more resilient to changes in the underlying code and better reflect real-world usage.

- every PR that adds or changes user-facing behaviour (a command, a flag, output, an error or exit code) adds or updates an acceptance scenario under [`tests/scenarios/`](tests/scenarios/README.md): a Markdown test plan that `npm run test:scenarios` runs (with the same `C8CTL_INTEGRATION`/`CAMUNDA_BASE_URL` gate as the integration tests) and `npm run test-plan` turns into the release checklist. The coverage guard [`tests/unit/scenario-coverage.test.ts`](tests/unit/scenario-coverage.test.ts) enforces it: every curated `verb:resource` and non-global flag in `COMMAND_REGISTRY` must be exercised by a scenario or listed in `tests/scenarios/coverage-allowlist/<verb>-<resource>.json` (one file per command), and that allow-list may only shrink (remove an entry once a scenario covers it; never add one for a new command). Generated `cluster-api` and `hub` operations are out of scope.

- don't use Promises in tests to wait for the overall system status to settle. Instead, use the polling helper from [tests/utils/polling.ts](tests/utils/polling.ts) to wait for specific conditions to be met.

### Help output: flag scoping rule

`c8ctl --help` (top-level) lists **only** the flags in `GLOBAL_FLAGS` (`src/framework/command-registry.ts`). Verb- and resource-specific flags appear under `c8ctl help <verb>` only.

There is **no opt-in mechanism** for promoting a verb-specific flag into the top-level Flags section. The previous `FlagDef.showInTopLevelHelp` field and the `(use with 'verb resource')` parenthetical workaround were removed in [#321](https://github.com/camunda/c8ctl/issues/321) / [#322](https://github.com/camunda/c8ctl/pull/322) because they produced misleading output: a flag listed at the root looks like it applies to every command.

If you find yourself wanting to promote a flag into the top-level Flags section:

- **If the flag genuinely applies to every (or nearly every) command** — add it to `GLOBAL_FLAGS`. It is now global.
- **If the flag is verb-specific but you want it discoverable** — keep it verb-specific. If an example would help, add an entry to the verb's `helpExamples` in `COMMAND_REGISTRY`; those examples are aggregated into the top-level `c8ctl --help` output under the global `Examples:` section, not into `c8ctl help <verb>`.
- **Do not** reintroduce a per-flag opt-in field on `FlagDef`. Class-scoped guards in `tests/unit/help.test.ts` (`Top-level help is scoped to global flags (#321)`) compare the rendered top-level Flags section against `Object.keys(GLOBAL_FLAGS)` and will fail if anything else leaks in.

### Agent instruction files

- [`CLAUDE.md`](CLAUDE.md) carries only the tenet that must always be in context (there are no flaky tests) and imports this file with `@AGENTS.md`.
- This file is the single source for everything else, including the triage procedure.
- The `.claude/skills/steward` skill only points here, so it adds no second copy of any rule.
- Derive, don't duplicate: duplicated content is limited to the stable tenet, so there is no drift surface. Add new rules here, not in `CLAUDE.md` or the skill.
- [`tests/unit/agent-instructions.test.ts`](tests/unit/agent-instructions.test.ts) guards the chain, including the steward skill's `description`, which is what makes an agent pick the skill for CI failures and PR events.

#### Checking that the chain still holds

Load behaviour depends on the Claude Code and harness version (see [the instruction-loading issue](https://github.com/camunda/c8ctl/issues/656)), so the guard test alone does not prove agents read this file. Check periodically, and whenever Claude Code or the agent harness changes version:

- Search agent-authored PRs and comments for "flaky", "flake", "unrelated", "pre-existing" and claims that a failure passed on re-run. Read each hit in context: it is a regression only if it dismisses a failure or reports a retry (the tenet itself, "there are no flaky tests", also matches).
- Check Actions `run_attempt` on agent-authored PRs: an agent should never re-run a job, and every failure should carry a diagnosis (test defect or product defect).
- Re-run the canary: in the additional-directory layout agent sessions use, ask a headless agent for two distinct tokens, one unique to this file and one unique to `CLAUDE.md`, and require both: a token present in both files would be found even if this file never loaded.
- If the Windows `cluster stop` orphan-process symptom recurs, the [signature-capture retry](https://github.com/camunda/c8ctl/pull/654) was not enough; make `cluster stop` independent of the signature query.

### Work environment

- when you are not in "Cloud" mode, make sure to evaluate the OS environment and adapt behavior accordingly
- prefer cross-platform solutions where reasonable

- always consult the GitHub repository camunda/orchestration-cluster-api-js for API details and usage examples. It is the main source of truth for how to interact with the Camunda 8 Orchestration Cluster API. As a backup, a copy of the REST API documentation is available in OpenAPI format in the `assets/c8/rest-api` folder. As a last resort, you should refer to the npm module https://www.npmjs.com/package/@camunda8/orchestration-cluster-api.

- always consult [`.github/SDK_GAPS.md`](.github/SDK_GAPS.md) for known SDK limitations before implementing features that interact with the Camunda SDK. When a newer SDK version is available, check whether gaps listed there have been resolved and update the file accordingly (mark resolved items, remove workarounds).

- consult [CONTEXT.md](CONTEXT.md) for CLI structure, resource aliases, and agent flags
- consult the [`docs/`](docs/) pages for command usage patterns — these are the single source of truth for user docs and are synced to camunda-docs
- consult [PLUGIN-HELP.md](PLUGIN-HELP.md) when working on the plugin system
- the `@camunda8/orchestration-cluster-api` version is part of the plugin contract: `c8ctl.createClient()` returns that SDK's client and plugins type-check against `@camunda8/cli` (never a separately pinned SDK). Bump it in a `fix(plugin-sdk): …` commit whose body names the new SDK version (Renovate does this), so the release notes tell plugin authors; never mark it breaking. `npm run check:plugin-types` (CI, `build` job) packs c8ctl and checks the published types, both `init plugin` scaffolds and `tests/fixtures/plugin-types/` (see PLUGIN-HELP.md)

### TypeScript conventions

- use modern TypeScript syntax and features
- **never use `any`** — use `unknown` and narrow with type guards. Enforced by Biome (`noExplicitAny`, `noImplicitAnyLet`, `noEvolvingTypes` — all set to `error`)
- **never use `as T` type assertions** — use type guards, narrowing, or `satisfies` instead. Enforced by a GritQL plugin (`plugins/no-unsafe-type-assertion.grit`) that applies to both `src/` and `tests/`. Exceptions: `as const` and import renames are allowed. If a cast is genuinely unavoidable, add a `// biome-ignore lint/plugin:` comment with a justification and a tracking issue reference
- don't reference issue/PR numbers (`#123`) in code, comments, test names or docs — state the reason instead. Only exception: the `biome-ignore` tracking issue above
- run `npx biome check` to verify — `biome.json` scopes this to `src/` and `tests/`. This runs as part of `npm run build`, CI, and the pre-commit hook (on staged files). Zero diagnostics required
- run `npx biome check --fix` before committing to auto-fix formatting and lint issues
- use modern Getter and Setter syntax for class properties. Examples:

```typescript
class MyClass {
  private _myProp: string;
  get myProp(): string {
    return this._myProp;
  }
  set myProp(value: string) {
    this._myProp = value;
  }
}
```

- prefer object-style function parameters over long parameter lists to be most flexible with parameter order. Example:

```typescript
function createUser({ name, email, age }: { name: string; email: string; age: number }) {
  // function body
}
```

- use `logger.ts:isRecord(value)` to narrow `unknown` to `Record<string, unknown>` (no `as` casts)
- prefer functional programming over OOP where reasonable
- prefer concise expressions over verbose control structures
- when outputting errors, provide clear, concise and actionable hints to the user
- pay attention to cross-platform compatibility (Linux, macOS, Windows). Native Windows is a supported, CI-verified platform (the `windows-latest` unit-test jobs in `.github/workflows/test.yml`; the merge queue runs them on Linux, macOS and Windows before a change reaches `main`, which is released on every push; a pull request runs them on Linux only unless it changes platform-sensitive code, listed in `scripts/select-unit-oses.ts`, or is labelled `ci:full-matrix`) — do not special-case WSL-only behavior.

### BPMN and DMN validation

- when creating or modifying `.bpmn` files, validate them with [bpmnlint](https://github.com/bpmn-io/bpmnlint) by running `npx bpmnlint <file>` before considering the task complete
- when creating or modifying `.dmn` files, validate them with [dmnlint](https://github.com/bpmn-io/dmnlint) by running `npx dmnlint <file>` before considering the task complete
- fix any reported errors before proceeding

### Terminal commands

- when running terminal commands through an AI agent or other automation tool, avoid heredocs (`<< EOF`) because they don't work reliably in zsh on macOS
- when using an AI agent or automation tooling, prefer its native file-editing capabilities for creating or modifying files
- for appending single lines from the shell in those workflows, `echo` or `printf` is fine: `echo "content" >> file.txt`

### Refactoring discipline

- **red/green refactor for new behaviour and bug fixes** — write the failing test first, then the minimal production change that makes it pass. The test serves two roles simultaneously: it encodes the acceptance criteria for the change, and it becomes a permanent regression guard. Writing the test first proves it can actually detect the defect or the missing behaviour; if a test passes before the production change lands, it isn't guarding anything. For bug fixes, scope the test to the defect *class*, not just the instance, so the same category of bug can't recur in a sibling code path
- behaviour tests are the regression guard — during behaviour-preserving refactors, do not modify behaviour tests. If a test fails, the production code is usually wrong, not the test. If a change intentionally modifies observable behaviour (for example CLI output, help text, or exit codes), update the affected behaviour tests and explicitly document and justify the intended behaviour change in the PR
- between refactors, always run `npm run typecheck` (`tsc --noEmit -p tsconfig.check.json`, covering `src/` and `tests/`), `npx biome check`, `npm run check:architecture` and the unit test files for the changed code and its direct callers to verify correctness (the full suite runs in CI)

#### There are no flaky tests

We do not acknowledge the existence of "flaky tests". A test that passes sometimes and fails other times is reporting one of two things:

1. **A test defect** — the test contains a race, an unbounded timeout, an order-of-operation assumption, an unsynchronised readiness signal, or a dependency on wall-clock timing. Fix the test so its outcome is deterministic for the behaviour it claims to assert.
2. **A product defect** — the production code has a race, a missed signal, an unhandled error path, or a resource it leaks under load. Fix the product.

Either way, an intermittent failure is a real defect that must be diagnosed and fixed before the change merges. Do not retry the CI job, mark the test `skip`, add a `.retry()`, or describe the failure as "flaky" or "unrelated" anywhere: PR descriptions, review comments and status updates. "Re-run and hope" is a coping strategy, not engineering.

When triaging an intermittent CI failure:

- Reproduce locally if possible (loops, resource pressure, timeout reduction). If you cannot reproduce, reason from first principles about what *could* differ between local and CI (load, filesystem semantics, signal delivery latency, parallel test interaction).
- Identify the specific race or assumption. Common shapes: polling for an output line that is printed *before* the relevant handler is registered; timeouts that double as correctness assertions; tests that share a temp directory across runs; tests that depend on event ordering across two processes.
- Pick category 1 vs category 2 explicitly in the fix commit message, and explain which signal the test was previously relying on and which deterministic signal it now relies on.
- If timeouts must be generous to absorb runner load, the timeout is a safety net — not a correctness signal. State this in a comment so future maintainers don't tighten it back into a race.

#### Coverage analysis before a behaviour-preserving refactor

Before starting any non-trivial refactor, **audit whether the surface you are about to change is sufficiently guarded**. A passing test suite is necessary but not sufficient — it only proves that *what is currently tested* still works. The risk of a refactor is the behaviour that nobody asserts.

Produce a short coverage table in the planning step that maps each behaviour you intend to preserve to the test that locks it in. For each row, ask:

- Does an existing test fail if this behaviour changes? If not, the behaviour is unguarded.
- Is the test scoped to the defect *class* (e.g. "all long-running handlers exit 0 on SIGINT") or only to one instance? Class-scoped guards are durable; instance-scoped guards rot.
- For lifecycle / signal / process-exit behaviours, does any test actually exercise the signal? `child.kill('SIGTERM')` does **not** exercise a `SIGINT` handler.

For every gap, **write the missing guard test first, on the pre-refactor branch**, and prove it passes against the current implementation. This is the **green/green discipline**:

1. **Green on the pre-refactor code** — proves the test encodes preserved behaviour, not aspirational behaviour.
2. **Green on the refactored code** — proves the refactor preserved it.

Land the guard tests in a separate PR off `main`, and merge that PR to `main` before the refactor PR merges. A guard test that lands together with the change it is supposed to guard is weaker — there is no recorded moment at which it passed against the old code, so reviewers cannot tell whether it would have caught a regression.

If you find that the surface is genuinely unguardable without a major investment (for example, full end-to-end tests of `mcp-proxy` against a remote MCP server), record that gap in the PR description and shrink the refactor scope rather than proceeding without a net.

### Command handler shape

Every command handler in `src/commands/**` follows the same shape. Pattern-matching on a nearby file is reliable **only** when every nearby file follows the canonical shape, so this section pins the invariants and lists the enforcement lints that protect them.

#### Canonical shape

```ts
import { defineCommand } from "../framework/index.ts";

export const myCommand = defineCommand("myverb", "my-resource", async (ctx, flags, args) => {
  const { client, profile, logger } = ctx;

  // 1. Dry-run check — must come BEFORE any I/O. Returns a DryRunResult
  //    if `--dry-run` was passed, or `null` to continue. The helper is
  //    bound to this invocation's flag and lives on `ctx`, so handlers
  //    never read dry-run state off the global runtime.
  const dr = ctx.dryRun({
    command: "myverb my-resource",
    method: "POST",
    endpoint: "/my-resources",
    profile,
  });
  if (dr) return dr;

  // 2. Validate inputs — throw typed errors. Never `process.exit(1)`.
  if (!args.key) throw new Error("Missing required argument: key");

  // 3. Optional intermediate progress for multi-step operations.
  logger.info(`Doing thing for ${args.key}…`);

  // 4. Do the work.
  const result = await client.doSomething({ key: args.key });

  // 5. Return a CommandResult — the framework renders it (text, JSON,
  //    field filtering). For commands that flow through framework
  //    rendering, prefer the typed kinds (`list`, `get`, `success`, …)
  //    over inline `logger.success` / `logger.json`. Side-effectful
  //    commands that handle their own output (e.g. `deploy`, `run`,
  //    `open` — multi-step progress + final summary) may return
  //    `{ kind: "none" }` and emit directly via `logger`. Long-running
  //    handlers return `{ kind: "never" }` (see below).
  return { kind: "get", data: result };
});
```

Long-running handlers (`watch`, `mcp-proxy`) return `{ kind: "never" }` and resolve a lifecycle promise on SIGINT instead of returning a payload. They still throw on validation errors and let the framework own the exit code.

#### Before / after

```ts
// ❌ Legacy shape — bypasses framework error rendering and dry-run helper.
export async function deploy(paths: string[], options: DeployOptions) {
  if (options.dryRun) {
    emitDryRun({ command: "deploy", method: "POST", endpoint: "/deployments", profile: options.profile });
    return;
  }
  if (paths.length === 0) {
    logger.error("At least one path is required");
    process.exit(1); // ⛔ skips finally, breaks --verbose stack traces
  }
  // …
}

export const deployCommand = defineCommand("deploy", "", async (ctx, flags) => {
  await deploy(ctx.positionals, { profile: ctx.profile, dryRun: flags.dryRun });
});
```

```ts
// ✅ Canonical shape — body inline, ctx.dryRun() helper, throws on failure,
//    returns a CommandResult.
export const deployCommand = defineCommand("deploy", "", async (ctx, flags) => {
  const dr = ctx.dryRun({ command: "deploy", method: "POST", endpoint: "/deployments", profile: ctx.profile });
  if (dr) return dr;

  if (ctx.positionals.length === 0) {
    throw new Error("At least one path is required");
  }
  const summary = await deployResources(ctx.positionals, { profile: ctx.profile });
  return { kind: "success", message: `Deployed ${summary.count} resources` };
});
```

#### Enforcement (don't drift back)

The shape is enforced by three lints/tests. Some of these are scaffolded under follow-up PRs (#334, #336) — once those land alongside this doc, all references below resolve to files on `main`.

1. **No `process.exit` under `src/commands/**`** — issue [#289](https://github.com/camunda/c8ctl/issues/289). Stable refs:
   - CI AST guard (live on `main`): [`tests/unit/no-process-exit-in-handlers.test.ts`](tests/unit/no-process-exit-in-handlers.test.ts).
   - Per-command structural guards (live on `main`): `tests/unit/{deploy,run,open,mcp-proxy,watch}-error-paths.test.ts`.
   - Editor-time GritQL plugin (shipped in PR [#334](https://github.com/camunda/c8ctl/pull/334)): [`plugins/no-process-exit-in-commands.grit`](plugins/no-process-exit-in-commands.grit), wired through `biome.json` `overrides`.
   - Underlying scanner: [`tests/utils/no-process-exit.ts`](tests/utils/no-process-exit.ts) (AST-based; correctly distinguishes `process.exit(...)` from `process.exitCode = N` — the latter is permitted because it lets the event loop drain naturally).
2. **All `COMMAND_DISPATCH` entries come from `defineCommand()`** — issue [#290](https://github.com/camunda/c8ctl/issues/290) (closed). [`tests/unit/command-dispatch-structure.test.ts`](tests/unit/command-dispatch-structure.test.ts) walks `COMMAND_DISPATCH` and rejects any entry that is not the marked output of `defineCommand` (via `DEFINE_COMMAND_MARKER`).
3. **Tests don't import handlers from `src/commands/**` (except type-only)** — issue [#291](https://github.com/camunda/c8ctl/issues/291). Staged guard shipped in PR [#336](https://github.com/camunda/c8ctl/pull/336) at [`tests/unit/test-import-boundary.test.ts`](tests/unit/test-import-boundary.test.ts) — uses a closed `PENDING_MIGRATION` allow-list (current violators) that can only shrink. Tests must drive commands via the `c8()` subprocess helper instead of importing handler internals.

#### When `{ kind: "never" }` applies

Long-running handlers — currently `watch` and `mcp-proxy` — correctly return `{ kind: "never" }`. The handler resolves a lifecycle promise on SIGINT after draining the event loop (closing watchers / sockets, aborting in-flight requests via `AbortController`, clearing pending timers) and the framework returns naturally with exit code 0. Do **not** call `process.exit()` from the SIGINT handler — let the event loop drain.

`mcp-proxy` additionally catches its own startup/shutdown errors and sets `process.exitCode = 1` (rather than `throw`) because STDIO is the MCP protocol channel and re-entering the framework's stdout-emitting error path would corrupt the stream. This deviation is documented in [`src/commands/mcp-proxy.ts`](src/commands/mcp-proxy.ts) and pinned by [`tests/unit/mcp-proxy-error-paths.test.ts`](tests/unit/mcp-proxy-error-paths.test.ts).

### Adding a new command

Commands are defined declaratively. The `COMMAND_REGISTRY` in `src/framework/command-registry.ts` is the single source of truth — help text, shell completions, `parseArgs` options, and validation are all derived from it. No metadata is duplicated anywhere.

#### Architecture overview

```
COMMAND_REGISTRY   →  metadata (flags, resources, help, validation)
defineCommand()    →  handler (receives typed flags + positionals)
COMMAND_DISPATCH   →  wiring (maps "verb:resource" to handler)
```

#### Step-by-step

##### 1. Declare the command in `COMMAND_REGISTRY`

Add or extend a verb entry in `src/framework/command-registry.ts`:

```typescript
// In COMMAND_REGISTRY:
myverb: {
  description: "Short description shown in help",
  helpDescription: "Longer description for `c8ctl help` (optional, falls back to description)",
  mutating: true,              // true = write operation, false = read-only
  requiresResource: true,      // true = `c8ctl myverb <resource>`, false = `c8ctl myverb`
  resources: ["my-resource"],  // canonical resource names this verb accepts
  flags: {
    ...SEARCH_FLAGS,           // spread shared flag sets
    myFlag: {
      type: "string",
      description: "A custom flag",
      short: "m",              // optional single-letter alias
    },
  },
  // Optional: per-resource flag overrides
  resourceFlags: {
    "my-resource": MY_RESOURCE_SEARCH_FLAGS,
  },
  // Optional: positional arguments
  resourcePositionals: {
    "my-resource": MY_RESOURCE_POSITIONALS,
  },
  // Optional: help metadata
  hasDetailedHelp: true,
  helpFooterLabel: "Show myverb usage",
  helpExamples: [
    { command: "c8ctl myverb my-resource", description: "Do the thing" },
  ],
},
```

##### 2. Define flag sets with `as const satisfies`

Flag sets must use `as const satisfies` to preserve concrete validator return types for `InferFlags`:

```typescript
const MY_RESOURCE_SEARCH_FLAGS = {
  myKey: {
    type: "string",
    description: "Filter by key",
    validate: MyBrandedKey.assumeExists,  // branded type validator
  },
} as const satisfies Record<string, FlagDef>;
```

The `validate` function narrows the handler parameter type automatically — if it returns `MyBrandedKey`, the handler receives `MyBrandedKey | undefined` (no cast needed).

Positional arguments work the same way:

```typescript
const MY_RESOURCE_POSITIONALS = [
  { name: "key", required: true, validate: MyBrandedKey.assumeExists },
] as const satisfies readonly PositionalDef[];
```

##### 3. Add resource aliases (if new resource)

If introducing a new resource, add aliases in `RESOURCE_ALIASES`:

```typescript
export const RESOURCE_ALIASES: Record<string, string> = {
  // ... existing aliases
  mr: "my-resource",
  "my-resources": "my-resource",  // plural form
};
```

##### 4. Write the handler with `defineCommand()`

Create a handler file in `src/commands/`:

```typescript
// src/commands/my-resource.ts
import { defineCommand } from "../framework/index.ts";

export const myverbMyResourceCommand = defineCommand(
  "myverb",
  "my-resource",
  async (ctx, flags, args) => {
    const { client, profile } = ctx;

    // flags.myFlag → string | undefined (inferred from FlagDef)
    // flags.myKey  → MyBrandedKey | undefined (inferred from validator)
    // args.key     → MyBrandedKey (required positional, branded)

    // Dry-run support (required for all commands)
    const dr = ctx.dryRun({
      command: "myverb my-resource",
      method: "POST",
      endpoint: "/my-resources",
      profile,
    });
    if (dr) return dr;

    const result = await client.doSomething({ key: args.key });

    // Return a CommandResult — the framework handles rendering
    return { kind: "get", data: result };
  },
);
```

**`CommandResult` kinds:**

| Kind | Use case | Data |
|------|----------|------|
| `list` | Search/list results with items array | `{ items, page?, sorting? }` |
| `get` | Single resource fetch | `{ data }` |
| `raw` | Raw text output (XML, YAML, etc.) | `{ content }` |
| `dry-run` | Dry-run preview | `{ command, method, url, body? }` |
| `info` | Informational messages | `{ message }` |
| `success` | Mutation confirmation | `{ message }` |
| `no-result` | Nothing to display | — |

The `ctx.dryRun()` helper checks the `--dry-run` flag (captured once at the composition root) and returns a `DryRunResult` if set, or `null` to continue. The raw boolean is also available as `ctx.isDryRun` for handlers that emit a custom dry-run payload (`deploy`, `identity`).

##### 5. Register in `COMMAND_DISPATCH`

Add the handler to the dispatch map in `src/command-dispatch.ts`:

```typescript
import { myverbMyResourceCommand } from "./commands/my-resource.ts";

export const COMMAND_DISPATCH: ReadonlyMap<string, AnyCommandHandler> = new Map([
  // ... existing entries
  ["myverb:my-resource", myverbMyResourceCommand],
]);
```

The key format is `"verb:resource"`. For resourceless verbs (like `deploy`), use `"verb:"`.

##### 6. Add tests

- **Unit tests** in `tests/unit/` — test the handler via the CLI subprocess helper `c8()`
- **Behaviour tests** — `c8('myverb', 'my-resource', '--dry-run')` proves end-to-end dispatch
- **Help tests** — verify the command appears in help output
- **Completion tests** — the new command is automatically included in shell completions (derived from registry)
- **Acceptance scenario** — a `tests/scenarios/<area>/<name>.md` that exercises the command and each of its flags (the coverage guard fails otherwise)

#### What you get for free

By adding the registry entry and dispatch wiring, these features are automatically derived:

- `c8ctl help` includes the command with description, flags, and examples
- `c8ctl help myverb` shows detailed help (if `hasDetailedHelp: true`)
- `c8ctl completion bash/zsh/fish` includes the verb, resource, and all flags
- `parseArgs` accepts the declared flags with correct types
- Flag validation runs at the boundary (branded types enforced)
- `--dry-run` support (via the `ctx.dryRun()` helper)
- Output rendering (JSON, table, fields filtering) handled by the framework
- Resource alias resolution (`mr` → `my-resource`) works everywhere

#### Resourceless commands

Some verbs don't take a resource (e.g. `deploy`, `run`, `watch`). Set `requiresResource: false` and `resources: []`, then register with an empty resource key:

```typescript
// Registry
deploy: {
  description: "Deploy resources",
  mutating: true,
  requiresResource: false,
  resources: [],
  flags: { ...DEPLOY_FLAGS },
},

// Dispatch
["deploy:", deployCommand]
```
