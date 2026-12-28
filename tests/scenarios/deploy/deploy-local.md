---
fixtures: deploy-scenario, deploy-scenario-classes, deploy-scenario-escaped, deploy-scenario-escaped-literal, deploy-scenario-posix, deploy-scenario-unicode, simple.bpmn
---

# c8 deploy: discovery and errors without a cluster

`c8 deploy [path...]` sends BPMN, DMN and form files to the cluster in one
deployment. A directory is scanned for files with a deployable extension
(`.bpmn`, `.dmn`, `.form`); `.c8ignore` excludes paths, `--extensions` and
`--all-extensions` widen the scan, and `--force` deploys any file type. An
explicit file path is always deployed as given.

`--dry-run` shows the deployment request and the files it would carry, so the
discovery rules are checked here without a cluster. The deployments themselves
are in `deploy-cluster.md`.

Prerequisites: none (no cluster is contacted). The fixture directory
`deploy-scenario` holds `order.bpmn`, `approval.dmn`, `order-form.form`,
`notes.md`, a `.c8ignore` with `drafts/`, and `drafts/draft.bpmn`.

## Phase 1: help

### Help for deploy lists its flags

```sh
c8 help deploy
```

```expect contains
Usage: c8ctl deploy [path...] [flags]
```

```expect contains
--extensions <extensions>
```

```expect contains
--all-extensions
```

```expect contains
--force
```

## Phase 2: what a deployment carries

### A single BPMN file

```sh
c8 deploy simple.bpmn --dry-run
```

```expect json
{"dryRun": true, "command": "deploy", "method": "POST", "url": "http://test-cluster/v2/deployments", "body": {"resources": [{"name": "simple.bpmn"}]}}
```

### A directory: BPMN, DMN and form, .c8ignore applied

`drafts/` is listed in the directory's `.c8ignore`, so `drafts/draft.bpmn` is
not deployed. `notes.md` is skipped, and the skip is reported on stderr.

```sh
c8 deploy deploy-scenario --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "approval.dmn"}, {"name": "order-form.form"}, {"name": "order.bpmn"}]}}
```

```expect not-contains
draft.bpmn
```

```expect not-contains
notes.md
```

```expect contains stderr
Skipped files with extensions not in the allow-list (.md)
```

### A .c8ignore negated class with a leading -

`deploy-scenario-classes/.c8ignore` holds `[!-.]eep/`: it ignores a directory
named `?eep` whose first character is neither `-` nor `.`. So `keep/` is
ignored and `-eep/deployed.bpmn` is deployed.

```sh
c8 deploy deploy-scenario-classes --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "deployed.bpmn"}]}}
```

```expect not-contains
kept-out.bpmn
```

### deployResources with a POSIX class selects like git

`deploy-scenario-posix/camunda.json` sets `deployResources` to
`**/[[:punct:]]a.bpmn`. git's `[:punct:]` holds every ASCII punctuation
character, `=` and `+` included, so `=a.bpmn` and `+a.bpmn` are deployed and
`xa.bpmn` is not.

```sh
c8 deploy deploy-scenario-posix --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "+a.bpmn"}, {"name": "=a.bpmn"}]}}
```

```expect not-contains
xa.bpmn
```

### A .c8ignore class with an escaped -

`deploy-scenario-escaped/.c8ignore` holds `[a\-z]x.bpmn`: the escaped `-` is a
literal member, not a range. So `ax.bpmn`, `-x.bpmn` and `zx.bpmn` are ignored
and `mx.bpmn` is deployed.

```sh
c8 deploy deploy-scenario-escaped --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "mx.bpmn"}]}}
```

```expect not-contains
ax.bpmn
```

```expect not-contains
-x.bpmn
```

```expect not-contains
zx.bpmn
```

### A .c8ignore escape outside a class

`deploy-scenario-escaped-literal/.c8ignore` holds `\!x.bpmn`: the backslash
escapes the `!`, so the line ignores the file named `!x.bpmn` instead of
negating `x.bpmn`. `x.bpmn` is deployed.

```sh
c8 deploy deploy-scenario-escaped-literal --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "x.bpmn"}]}}
```

```expect not-contains
!x.bpmn
```

### A .c8ignore negated class with dot and Unicode names

`deploy-scenario-unicode/.c8ignore` holds `[!a-z]x.bpmn`. Like git, the class
matches a leading `.` and one byte, not one character. So `.x.bpmn` is
ignored, while `éx.bpmn` (two bytes before the `x`) and `mx.bpmn` are deployed.
Directory discovery skips dot-prefixed files before it reads `.c8ignore`, so
the files are named explicitly: explicit files are checked against `.c8ignore`
without that skip, so this checks the class's dot matching.

```sh
c8 deploy deploy-scenario-unicode/.x.bpmn deploy-scenario-unicode/mx.bpmn deploy-scenario-unicode/éx.bpmn --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "mx.bpmn"}, {"name": "éx.bpmn"}]}}
```

```expect not-contains
.x.bpmn"
```

### Several explicit files

```sh
c8 deploy deploy-scenario/approval.dmn deploy-scenario/order-form.form --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "approval.dmn"}, {"name": "order-form.form"}]}}
```

```expect not-contains
order.bpmn
```

### --extensions adds a file type to the scan

```sh
c8 deploy deploy-scenario --extensions .md --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "approval.dmn"}, {"name": "notes.md"}, {"name": "order-form.form"}, {"name": "order.bpmn"}]}}
```

```expect not-contains
draft.bpmn
```

```expect exact stderr
```

### --all-extensions scans every server-supported type

```sh
c8 deploy deploy-scenario --all-extensions --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "notes.md"}, {"name": "order.bpmn"}]}}
```

```expect not-contains
draft.bpmn
```

### --force deploys any file type

```sh
c8 deploy deploy-scenario --force --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "notes.md"}, {"name": "order.bpmn"}]}}
```

```expect not-contains
draft.bpmn
```

### An explicit file bypasses the extension allow-list

```sh
c8 deploy deploy-scenario/notes.md --dry-run --json
```

```expect json
{"body": {"resources": [{"name": "notes.md"}]}}
```

## Phase 3: errors

### A path that does not exist

```sh
c8 deploy missing.bpmn
```

exit: 1

```expect contains stderr
✗ Failed to deploy
  No deployable files found in the specified paths
```

### The cluster cannot be reached

The scenario's base URL (`http://test-cluster/v2`) does not resolve.

```sh
c8 deploy simple.bpmn
```

exit: 1

```expect contains stderr
✗ Deployment failed
```

### With --json, the failure carries a stable code

```sh
c8 deploy simple.bpmn --json
```

exit: 1

```expect contains stderr
"message":"Deployment failed"
```

```expect contains stderr
"code":"connection-failed"
```

### manual: Deploying the current directory of a Camunda project

```sh
c8 deploy
```

Run it in a subdirectory of a project with a `camunda.json` at its root: the
whole project root is deployed (not only the subdirectory), and the table lists
every file with its type, ID, version and key.

### manual: An unreadable folder no deployResources pattern provably reaches is skipped

In a project whose `camunda.json` has
`"deployResources": ["a/**", "@(a/x|b)/**"]`, with `a/x/main.bpmn` and an
unreadable folder `c/` (`chmod 000 c`, POSIX, not as root):

```sh
c8 deploy --dry-run
```

The command succeeds, previews only `a/x/main.bpmn`, and warns
`Skipping …/c: it cannot be read …`. With `"deployResources": ["**/*.bpmn"]`
instead, which provably reaches `c/`, the command fails with
`Cannot read …/c`.

The same holds for brace patterns whose groups are ambiguous or sit inside a
character class: with `"deployResources": ["a/**", "{x,[a{]}/main.bpmn"]` or
`["a/**", "[{]x/main.bpmn"]`, the command succeeds and warns
`Skipping …/c: it cannot be read …`. A pattern with a fixed prefix through the
unreadable folder, such as `["a/**", "c/{x,[a{]}/main.bpmn"]`, still provably
reaches `c/`, so the command fails with `Cannot read …/c`. (Not automated: needs POSIX permissions and a non-root user;
covered by `tests/unit/deploy-resources-unreadable.test.ts`.)

### manual: An ambiguous brace group never enters an unreadable folder it cannot reach

In a project whose `camunda.json` has
`"deployResources": ["resources/{x,[a,b]}/main.bpmn"]`, with
`resources/x/main.bpmn` and an unreadable folder `resources/other/`
(`chmod 000 resources/other`, POSIX, not as root):

```sh
c8 deploy --dry-run
```

The command succeeds, previews only `resources/x/main.bpmn`, and prints no
warning for `resources/other`: the group cannot reach it, so it is never
entered. Make `resources/x/` unreadable instead (`chmod 000 resources/x`):
the pattern reaches it, so the command fails with `Cannot read …/x`.
(Not automated: needs POSIX permissions and a non-root user; covered by
`tests/unit/deploy-resources-brace-class-pruning.test.ts`.)

## Credentials in the cluster URL

### A deploy error does not echo base URL credentials

```sh
CAMUNDA_BASE_URL=http://demo:canary-pw-1345@127.0.0.1:9/v2 c8 deploy simple.bpmn
```

exit: 1

```expect not-contains stdout
canary-pw-1345
```

```expect not-contains stderr
canary-pw-1345
```

### A deploy error in JSON mode does not echo base URL credentials

```sh
CAMUNDA_BASE_URL=http://demo:canary-pw-1345@127.0.0.1:9/v2 c8 deploy simple.bpmn --json
```

exit: 1

```expect not-contains stdout
canary-pw-1345
```

```expect not-contains stderr
canary-pw-1345
```
