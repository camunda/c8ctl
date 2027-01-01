# SDK Gaps

## How to use this file

This file tracks known gaps and limitations in the SDKs used by c8ctl. **GitHub agentic workflows must check this file before implementing features that interact with the Camunda SDK.** If a gap listed here affects your work:

1. Check whether a newer SDK version resolves the gap - if so, update the entry (mark it resolved, remove workarounds).
2. If the gap is still open, apply the documented remediation/workaround.
3. Create a GitHub Issue for any unresolved gap that blocks or degrades a feature, referencing this file.

When a new SDK limitation is discovered during development, add it here following the entry format below.

---

## Open Gaps

- [ ] **`totalItems` is the page size for latest-version process definition searches on Camunda 8.8**
  - **Component:** Camunda 8 REST API, not the SDK. Affects 8.8 (checked up to 8.8.51) and 8.9 before 8.9.9, with Elasticsearch or OpenSearch.
  - **Behavior:** `POST /process-definitions/search` with `isLatestVersion: true` returns the number of items on the page as `page.totalItems`. Fixed in 8.9.9 and 8.10 by [camunda/camunda#55156](https://github.com/camunda/camunda/pull/55156); `stable/8.8` does not have the fix.
  - **Affected:** `c8ctl list process-definition`, which lists only the latest versions by default, and the `listProcessDefinitions` service.
  - **Impact:** Paging that stops at `totalItems` would end after the first page and leave out the other definitions without a warning.
  - **Workaround (exception granted by a maintainer in [c8ctl#1713](https://github.com/camunda/c8ctl/pull/1713)):** `searchProcessDefinitions()` in `src/services/search.ts` passes `ignoreTotal` to `fetchAllPages()` (`src/core/client.ts`), which then reads pages until one is empty. This costs one extra request unless `--limit` is reached first.
  - **Remediation:** Reported upstream in [camunda/camunda#74927](https://github.com/camunda/camunda/issues/74927). Remove `ignoreTotal` once c8ctl no longer supports an 8.8 release without the fix.

- [ ] **Hub SDK sends the request unauthenticated when the token request fails**
  - **SDK:** `@camunda8/hub-api` **0.2.0**
  - **Behavior:** The request interceptor swallows the `CamundaAuthError` (`TOKEN_FETCH_FAILED`) from a failed OAuth token request (rejected credentials, unreachable `CAMUNDA_OAUTH_URL`) and sends the Hub request without an `Authorization` header.
  - **Affected:** `c8ctl hub` commands with OAuth client credentials.
  - **Impact:** Rejected credentials surface as Hub's 401, which `classifyHubError` maps to the credentials hint; an unreachable token endpoint is not named. `classifyHubError` already maps a `TOKEN_FETCH_FAILED` error (401/403/400 to `unauthorized`, otherwise `connection-failed` naming `CAMUNDA_OAUTH_URL`) for when the SDK propagates it.
  - **Remediation:** Reported upstream in [camunda/camunda-hub-api-js#11](https://github.com/camunda/camunda-hub-api-js/issues/11). Once fixed, add an end-to-end test for a token endpoint failure in `tests/unit/hub.test.ts`.

- [ ] **Transitive `typed-env` package emits a bundler warning**
  - **SDK:** Installed `@camunda8/orchestration-cluster-api` **11.0.0-alpha.25**, depending on `typed-env` **2.0.0**.
  - **Behavior:** `typed-env/package.json` declares `"sideEffects": "false"` as a string. esbuild requires a boolean or array and emits a warning during plugin bundling.
  - **Affected:** `npm run build` and the distribution build performed by `npm test`.
  - **Impact:** Commands exit successfully, but the warnings-fatal release gate remains blocked. The complete Node 22 migration verification recorded this warning twice.
  - **Remediation:** Correct the upstream package metadata and consume a corrected dependency release. Do not suppress the warning or patch the dependency locally. Reported upstream in the [typed-env metadata issue](https://github.com/itslukej/typed-env/issues/2) and tracked downstream in the [orchestration-cluster-api-js issue](https://github.com/camunda/orchestration-cluster-api-js/issues/665). Neither package has a newer published release that resolves this warning.

- [ ] **Process instance suspend/resume endpoints not available before Camunda 8.10**
  - **SDK:** `@camunda8/orchestration-cluster-api` - current version **11.0.0-alpha.25**
  - **Behavior:** The SDK client exposes `suspendProcessInstance()`/`resumeProcessInstance()` (`POST /process-instances/{key}/suspension` and `/resumption`) and the types compile against every supported server version, but the REST API gateway on Camunda 8.8/8.9 returns `404 Not Found [suspendProcessInstance]: No endpoint POST /v2/process-instances/{key}/suspension.` — the endpoint only exists starting with 8.10.
  - **Affected:** `c8ctl suspend process-instance` / `c8ctl resume process-instance` (#57996).
  - **Impact:** Running either command against an 8.8/8.9 cluster surfaces the gateway's 404 as a normal command error (no special-casing needed — the framework's error path already renders it clearly). The live CLI integration tests for these commands (`tests/integration/process-instances.test.ts`) are skipped on `CAMUNDA_VERSION` 8.8/8.9 via `suspendResumeSkip`, mirroring the existing `businessIdSkip` pattern in the same file.
  - **Remediation:** None needed — this is a platform version floor, not an SDK defect. Revisit only if a future SDK release needs adjusting for a change in the endpoint's shape.

- [ ] **Secrets list endpoint not available before Camunda 8.10**
  - **SDK:** `@camunda8/orchestration-cluster-api` - current version **11.0.0-alpha.26**
  - **Behavior:** The SDK client exposes `listSecrets()` (`POST /secrets/list`) for every server version, but the endpoint only exists starting with 8.10 (`x-added-in-version: "8.10"` in the `stable/8.10` spec of camunda/camunda).
  - **Affected:** `c8ctl list secrets`.
  - **Impact:** Against an 8.8/8.9 cluster, the gateway's 404 is a normal command error (`not-found`). `tests/integration/secrets.test.ts` skips on `CAMUNDA_VERSION` 8.8/8.9 via `secretsSkip`.
  - **Remediation:** None needed — this is a platform version floor, not an SDK defect.

- [ ] **Process definition suspend/resume endpoints not available before Camunda 8.11**
  - **SDK:** `@camunda8/orchestration-cluster-api` - current version **11.0.0-alpha.25**. The SDK moved from 10.x to this pre-release major (first at 11.0.0-alpha.6) to get `suspendProcessDefinitions()`/`resumeProcessDefinitions()`; no 10.x release has them.
  - **Behavior:** The SDK client exposes `suspendProcessDefinitions()`/`resumeProcessDefinitions()` (`POST /process-definitions/suspension` and `/resumption`) and the types compile against every supported server version, but the REST API gateway on Camunda 8.8, 8.9 and 8.10 returns `404 Not Found` because the endpoints only exist starting with 8.11.
  - **Affected:** `c8ctl suspend process-definition` / `c8ctl resume process-definition`.
  - **Impact:** Running either command against an 8.8-8.10 cluster surfaces the gateway's 404 as a normal command error. The live CLI integration tests for these commands (`tests/integration/process-definitions.test.ts`) are skipped on `CAMUNDA_VERSION` 8.8-8.10 via `pdSuspendResumeSkip`, so they do not run in CI until an 8.11 matrix entry exists.
  - **Remediation:** None needed, this is a platform version floor and not an SDK defect. Revisit the pre-release SDK dependency once a stable release carries these methods.

- [ ] **Cluster variables not available before Camunda 8.9; `kind`, `metadata` and own authorizations before 8.10**
  - **SDK:** `@camunda8/orchestration-cluster-api` - current version **11.0.0-alpha.24**
  - **Behavior:** The SDK exposes the `/cluster-variables` endpoints, the `kind` and `metadata` fields, and `searchOwnAuthorizations()` (`POST /authentication/me/authorizations/search`) for every server version. The REST API has no `/cluster-variables` endpoints on 8.8; `kind`, `metadata` and the own authorizations search are new in 8.10 (`stable/8.9` and `stable/8.10` specs in camunda/camunda).
  - **Affected:** `c8ctl list|search|get|create|update|delete cluster-variable`, `--kind`, `--metadata`, `c8ctl search authorization --own`.
  - **Impact:** Against an older cluster, the gateway's error is a normal command error. `tests/integration/cluster-variables.test.ts` skips on `CAMUNDA_VERSION` 8.8 (`clusterVariablesSkip`) and skips the 8.10 features on 8.8/8.9 (`camunda810Skip`).
  - **Remediation:** None needed — this is a platform version floor, not an SDK defect.

- [ ] **Cluster variable `value` typed as an object only**
  - **SDK:** `@camunda8/orchestration-cluster-api` - current version **11.0.0-alpha.24**
  - **Behavior:** `create*ClusterVariable()` and `update*ClusterVariable()` type `value` as `{ [key: string]: unknown }`. The REST API accepts any JSON value: Camunda 8.10.6 stores a string, a number or an array as well.
  - **Affected:** `c8ctl create|update cluster-variable --value`.
  - **Impact:** c8ctl accepts JSON objects only and rejects other values before the request.
  - **Remediation:** Report upstream to camunda/orchestration-cluster-api-js; once the SDK accepts any JSON value, relax `requireValue()` in `src/services/cluster-variables.ts`.

- [ ] **No config flag to disable the automatic `/v2` suffix on `CAMUNDA_REST_ADDRESS`**
  - **SDK:** `@camunda8/orchestration-cluster-api` - current version **11.0.0-alpha.25**. 11.0.0-alpha.6 added the `CAMUNDA_REST_ADDRESS_EXACT` flag (see Remediation); the workaround below has not been migrated to it yet.
  - **Behavior:** `hydrateConfig()` always appends `/v2` to `CAMUNDA_REST_ADDRESS` unless the value already ends with `/v2` or `/v2/`. Before 11.0.0-alpha.6 there is no override.
  - **Affected:** gateway/proxy-fronted profiles whose base path doesn't match this convention (`c8ctl add profile --exactBaseUrl`, #547).
  - **Impact:** `createClient()` (`src/core/client.ts`) works around this by passing a custom `fetch` (`buildGatewayFetch`) that rewrites the outgoing `Request`'s URL, replacing the SDK-computed `.../v2` prefix with the profile's literal `baseUrl`. `restBaseUrlForProfile()` (`src/core/client.ts`) mirrors the same suffixing rule for the URLs that `--dry-run` previews show.
  - **Remediation:** The SDK now has the opt-out flag `CAMUNDA_REST_ADDRESS_EXACT` (it also trims trailing slashes). Once the SDK is on a stable release that includes it, set the flag instead and remove `buildGatewayFetch`'s URL-rewriting branch and the mirrored logic in `restBaseUrlForProfile()`. Tracked upstream: [camunda/orchestration-cluster-api-js#499](https://github.com/camunda/orchestration-cluster-api-js/issues/499).

---

## Resolved Gaps

- [x] **No exported operation metadata (method and path per operation)**
  - **Resolved in:** `@camunda8/orchestration-cluster-api` **11.0.0-alpha.20** ([camunda/orchestration-cluster-api-js#777](https://github.com/camunda/orchestration-cluster-api-js/issues/777))
  - **Affected:** every `--dry-run` preview: the `ctx.dryRun(...)` calls in `src/commands/`, the identity `assign`/`unassign` previews and the `feel` default plugin hardcoded their method and path, and several had drifted from the spec (`assign` showed `POST` instead of `PUT` and reversed the path segments for user, group and mapping-rule targets; `correlate message` previewed `/messages/correlation` but sends the publish request; `search variables` left out its `truncateValues` query parameter).
  - **Resolution:** The SDK exports an operation map from `@camunda8/orchestration-cluster-api/operations` (`operations`, `buildOperationUrl`), keyed by `CamundaClient` method name. `ctx.dryRun()` (`src/framework/command-framework.ts`) now takes the `operation` the command calls plus its `pathParams` and derives the method and URL from the map; the `feel` plugin takes its endpoint from `operations.evaluateExpression`. `tests/unit/dry-run-matches-request.test.ts` checks that each preview matches the request the command sends.

- [x] **`searchElementInstanceWaitStates` method missing**
  - **Resolved in:** `@camunda8/orchestration-cluster-api` **10.0.0-alpha.43**
  - **Affected endpoint:** `POST /v2/element-instances/wait-states/search`
  - **Resolution:** The SDK client now exposes `searchElementInstanceWaitStates(input, consistency, options?)`. `c8ctl search wait-state` (`src/commands/search.ts`) calls it via `fetchAllPages()` like every other search command; the `resolveAuthHeaders()` + `rawPostWithHeaders()` workaround was removed. The raw-POST helpers were later deleted (https://github.com/camunda/c8ctl/issues/985): an operation the SDK lacks is an upstream gap to report, not something to work around with a raw `fetch`.

- [x] **`WaitStateType` enum not exported from SDK**
  - **Resolved in:** `@camunda8/orchestration-cluster-api` **10.0.0-alpha.43**
  - **Affected type:** `WaitStateTypeEnum` (JOB, MESSAGE, USER_TASK, TIMER, SIGNAL, CONDITION)
  - **Resolution:** The SDK now exports `WaitStateTypeEnum` (all six values, including CONDITION). The local `WAIT_STATE_TYPE_ENUM` literal in `src/framework/command-registry.ts` was removed in favour of the SDK export.

- [x] **`JobFilter` missing date-range fields**
  - **Resolved in:** `@camunda8/orchestration-cluster-api` **9.1.0**
  - **Fields:** `creationTime` and `lastUpdateTime` are available as `DateTimeFilterProperty`.
