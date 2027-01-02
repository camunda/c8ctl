# Acceptance scenarios

Each file here is a test plan a person can read and a test the CI runs. A
scenario lives in `tests/scenarios/<area>/<name>.md` and describes what a
feature does, what it needs, and the commands to run with their expected output.

```sh
# Runs against a disposable cluster only (same gate as test:integration)
C8CTL_INTEGRATION=1 CAMUNDA_BASE_URL=http://localhost:8080/v2 npm run test:scenarios
npm run test:scenarios -- tests/scenarios/open          # a directory
npm run test:scenarios -- 'tests/scenarios/**/deploy*'  # a glob
npm run test-plan -- --out test-plan.md                 # the release checklist
```

Never set `C8CTL_INTEGRATION=1` against a cluster you care about: scenarios
deploy and start processes. Scenarios without `cluster: true` only use
`--dry-run` or local behaviour; they can also be run directly with
`node --experimental-strip-types --test tests/scenarios/scenarios.test.ts`
(the cluster scenarios are then skipped).

## Format

````markdown
---
cluster: true
fixtures: simple.bpmn
---

# Deploy and run

What the feature is, and what the scenario needs.

## Optional group heading

### Run starts an instance

```sh
c8 run simple.bpmn
```

capture: piKey = regex:\[Key: (\d+)\]

```expect contains
Process instance created
```

### Get it

```sh
c8 get pi {{piKey}} --json
```

retry: 60s

```expect json
{"processInstanceKey": "{{piKey}}"}
```

### manual: Operate shows it

```sh
c8 open operate
```

The instance is listed in Operate.
````

### Setup (optional block between `---` lines at the top)

| Key | Meaning |
| --- | --- |
| `cluster: true` | The scenario needs a cluster. Its commands get `CAMUNDA_BASE_URL` (and `CAMUNDA_USERNAME`/`CAMUNDA_PASSWORD`) from the runner. Without it, commands see `CAMUNDA_BASE_URL=http://test-cluster/v2` and must not reach a cluster. |
| `fixtures: a.bpmn, dir` | Files or directories from `tests/fixtures/`, copied into the scenario's working directory, where every command runs. |
| `git-repo: name branch source:path` | A git repository `name` in the working directory, with one commit on `branch` holding `source` (a file or directory, relative to the repository root) at `path` (repeat for more). Steps reach it at `{{cwdUrl}}/name`, e.g. to fetch from a local copy instead of the network. |
| `env: NAME=value` | An environment variable for every command (repeat the line for more). |
| `profile: name [baseUrl]` | A profile in the scenario's data dir (repeat for more). Without a base URL it uses the scenario's cluster and credentials. |
| `login: profile user` | A stored login of `user` for a profile of this setup, as `c8 auth login` leaves it (repeat for more). It is for display only: its token is expired, so a request with it fails. |
| `use-profile: name` | Makes that profile active, as `c8 use profile` would. |
| `tenant: id` | The active tenant, as `c8 use tenant` would. |
| `output: text \| json` | The session output mode (default `text`). |
| `camunda: 8.9` | The oldest Camunda minor version the scenario needs. It is skipped when `CAMUNDA_VERSION` names an older one (and runs when it is unset). |

Every scenario command runs with an environment built from an empty base: a
temporary `HOME` and config dirs, its data dir, `CAMUNDA_BASE_URL`, the variables
from `env:`, and only `PATH` and the temp-dir variables from your shell. Nothing
else is inherited (no `CAMUNDA_*`, `ZEEBE_*`, `C8CTL_*` or proxy variables), so a
scenario can never reach a real cluster with real credentials. Credentials
(`CAMUNDA_USERNAME`, `CAMUNDA_PASSWORD`) reach only `cluster: true` scenarios run
through the integration gate, and only when the scenario sets no credentials of its
own in `env:`: a scenario's credentials replace the runner's, never mix with them.

A `json` expectation matches value types exactly: `"1"` does not match `1`.
Runner arguments select exactly the named files or directories (or globs), never a
prefix of a file name.

Every scenario gets its own data dir and working directory, so it never sees
another scenario's (or your own) profiles and session.

### Steps

- A step is a `###` heading. `##` headings group steps (phases); the `#` heading
  is the scenario title. Text before the first step is the intro.
- A step has one ` ```sh ` block with one command, `c8 …` or `c8ctl …`, optionally
  prefixed with `NAME=value` environment assignments. Quotes work as in a shell;
  pipes and redirects do not.
- ` ```expect [exact|contains|not-contains|json|json-length] [stdout|stderr] ` blocks say what
  the output must show (defaults: `contains`, `stdout`). A step may have several.
  - `exact`: the whole output, ignoring trailing whitespace. An empty block means
    the stream is empty.
  - `contains`: the text appears somewhere; `not-contains`: it does not.
  - `json`: the output is JSON (one value, or JSON lines, of which the last is
    used; any non-JSON line fails the match) and contains the expected JSON as a
    subset: objects may have more keys, and each expected array item must match
    some actual item.
  - `json-length`: the block holds one non-negative integer N; the output is JSON
    (parsed as for `json`) and is an array of exactly N items. Use it with a
    `json` block when the item count matters, e.g. to check `--limit=1`, since a
    `json` array only says which items are present.
- `{{*}}` in an expectation matches any text.
- `{{cwdUrl}}` is the scenario's working directory as an absolute `file://` URL
  (use it rather than `file://./…`, which is not portable to Windows).
- Directives, each on its own line in the step:
  - `exit: N`: the expected exit code (default `0`).
  - `capture: name = regex:<pattern>` (first group) or `capture: name = json:<a.b.c>`
    (dot path), optionally followed by `from stderr`. Later steps use the value
    as `{{name}}` in their commands and expectations.
  - `retry: 30s`: re-run the step until it passes, for searches that are
    eventually consistent.
- `### manual: <title>` is a step a person checks (a browser opens, interactive
  prompts, SaaS OAuth, Windows shells, Desktop Modeler). Its text says what to
  check; it may show the command in a ` ```sh ` block. Manual steps never run,
  but they appear in the checklist and count for coverage.

When a step fails, the report names the scenario file and line, the command,
the expected and the actual output and exit code; the scenario's remaining steps
are skipped.

## Coverage

`tests/unit/scenario-coverage.test.ts` (a unit test, no cluster) requires every
curated `verb:resource` in `COMMAND_REGISTRY`, and each of its flags except the
global ones, to be used by some scenario command. Entries without a scenario yet
are listed in `coverage-allowlist/`, one file per command (`<verb>-<resource>.json`,
e.g. `get-form.json`, a sorted JSON array), so parallel scenario PRs edit
different files. The list may only shrink: when a scenario
covers an entry, remove it, and delete a file once it is empty. Generated `cluster-api` and `hub`
operations are out of scope.

## CI

- A pull request's integration job runs the scenarios it adds or changes, plus
  those of the commands it touches (`scripts/select-scenarios.ts`: command files
  map to commands through `src/command-dispatch.ts`, plugin directories to their
  verb; anything unclear runs every scenario).
- Other runs (push to `main`, release, merge queue) run every scenario.
- The selection is split across the three integration shards of each
  Node/Camunda pair (`select-scenarios.ts --shard <i>/3`): each shard
  runs its part against its own cluster, after its integration tests, and
  every file runs on exactly one shard. The split is balanced by the seconds
  per file in `scenario-durations.json` (a new file counts as the median).
  Refresh it from the CI logs of a full run (download each shard's
  "Run acceptance scenarios" log):
  `node --experimental-strip-types scripts/select-scenarios.ts --update-durations <log>...`.
  `tests/unit/scenario-shards.test.ts` fails when a scenario file has no
  recorded duration.
- `.github/workflows/scenarios-nightly.yml` runs every scenario nightly on the
  integration matrix (unsplit, per cell).
