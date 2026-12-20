---
fixtures: deploy-scenario
---

# c8 watch

`c8 watch [path...]` (alias `c8 w`) deploys files when they change. It keeps
running until stopped with Ctrl+C, so the watch loop itself is checked by a
person; the argument errors, which end the command, are automated.

A rejected file (`INVALID_ARGUMENT`, e.g. invalid BPMN) is reported and
watching goes on, with or without `--force`. Any other deployment error (for
example an unreachable cluster) is meant to stop the watcher unless `--force`
is set; today it does not (known defect: the file-change handler in
`src/commands/watch.ts` logs the failure and keeps watching).
Source: `src/commands/watch.ts` (`continueOnUserError: true`,
`continueOnError: flags.force`) and `src/commands/helpers/deploy-helpers.ts`
(`isUserFixable = problemTitle === "INVALID_ARGUMENT"`); documented in
`docs/development-workflows.md`, "Continue watching after deployment errors".

Prerequisites: none for the automated steps. The manual steps need a cluster
(`CAMUNDA_BASE_URL`) and the fixture directory `deploy-scenario` (see
`deploy-local.md`). They run on every supported version (8.8, 8.9 and 8.10+);
only the `--extensions` / `--all-extensions` steps behave differently on 8.8
and 8.9, as described in those steps.

## Phase 1: help

### Help for watch lists its flags and alias

```sh
c8 help watch
```

```expect contains
Alias: w
```

```expect contains
--project
```

```expect contains
--process-application           Alias for --project (deprecated)
```

```expect contains
--pa                            Alias for --project (deprecated)
```

## Phase 2: errors

### A path that does not exist

```sh
c8 watch missing-dir
```

exit: 1

```expect contains stderr
✗ Failed to watch
```

```expect contains stderr
Path does not exist: {{*}}missing-dir
```

### The alias reports the same error

```sh
c8 w missing-dir
```

exit: 1

```expect contains stderr
Path does not exist: {{*}}missing-dir
```

### --project needs a project marker

`deploy-scenario` has no `camunda.json` or `.process-application` above it.

```sh
c8 watch deploy-scenario --project
```

exit: 1

```expect contains stderr
--project: no camunda.json or .process-application marker found above
```

### --process-application is an alias for --project

```sh
c8 watch deploy-scenario --process-application
```

exit: 1

```expect contains stderr
no camunda.json or .process-application marker found above
```

### --pa is an alias for --project

```sh
c8 watch deploy-scenario --pa
```

exit: 1

```expect contains stderr
no camunda.json or .process-application marker found above
```

## Phase 3: the watch loop

### manual: Watching deploys changed files

```sh
c8 watch deploy-scenario
```

The output ends with `Watching for changes`. Edit `order.bpmn` (change a task
name; saving unchanged content deploys nothing, as watch skips identical
content): the output shows `Change detected: order.bpmn` and `Deployment successful` with the
deployed process. Editing `drafts/draft.bpmn` (ignored by `.c8ignore`) or
`notes.md` deploys nothing. Ctrl+C stops the watcher with exit code 0.

### manual: Watching survives a rejected deployment (INVALID_ARGUMENT)

```sh
c8 watch deploy-scenario
```

Replace `order.bpmn` with invalid BPMN (for example a start event whose
outgoing sequence flow does not exist). The output shows `Deployment failed`
with the cluster's `INVALID_ARGUMENT` detail, and the watcher keeps running
(no `--force` needed). Restore the valid file: `Deployment successful` follows.

### manual: --force keeps watching after other errors

```sh
c8 watch deploy-scenario --force
```

Once the watcher is ready, stop the cluster (changing `CAMUNDA_BASE_URL` in
the shell does not affect a running watcher) and change a task name in
`order.bpmn`: the connection error is reported and the watcher keeps
running. Without `--force` the same error is meant to end the watcher with
exit code 1, but today the watcher logs it and keeps running (known defect,
see the introduction); record that as the current behaviour, not a failure.

### manual: --extensions watches more file types

```sh
c8 watch deploy-scenario --extensions .md
```

On Camunda 8.10+, changing the content of `notes.md` now triggers a
deployment of it (the cluster accepts or rejects it as a generic resource).

On Camunda 8.8 and 8.9 this is expected, not a failure: the startup output
shows `Warning: server does not support extended extensions (requires 8.10+).
Falling back to default extensions (.bpmn, .dmn, .form, .rpa).`, and changing
`notes.md` deploys nothing. Source: the version check in `src/commands/watch.ts`
(`checkServerSupportsExtensions`, `MIN_EXTENDED_EXTENSIONS_VERSION` in
`src/utils/command-local/deploy-version.ts`).

### manual: --all-extensions watches every server-supported type

```sh
c8 watch deploy-scenario --all-extensions
```

As with `--extensions .md`: on Camunda 8.10+ changing the content of
`notes.md` triggers a deployment; on 8.8 and 8.9 the same fallback warning is
shown and `notes.md` is not deployed.

### manual: --project watches the whole project

```sh
c8 watch sub-folder --project
```

Run it in a project with a `camunda.json` at its root: a change anywhere in the
project deploys the whole project root, not only `sub-folder`.

### manual: --project ignores churn in ignored folders

```sh
c8 watch sub-folder --project
```

In the same project, with `drafts/` ignored by `.c8ignore`, repeatedly create
and delete a folder under `drafts/` (for example
`mkdir -p drafts/tmp/x && rm -rf drafts/tmp`, several times in quick
succession). The output shows no warning about entries that cannot be watched,
no recovery message and no `Change detected` or deployment.

### manual: --project deploys a save during folder churn

```sh
c8 watch sub-folder --project
```

In the same project, in a folder that is not ignored, repeatedly create and
delete a temporary folder (for example
`for i in $(seq 50); do mkdir -p tmp/x && rm -rf tmp; done`) and, while that
runs, change a task name in `order.bpmn` and save it. The output shows
`Change detected` and `Deployment successful` with the saved version; a folder
that disappears during the scan is skipped, not reported as unreadable.

### manual: --project warns once about an unreadable folder

```sh
c8 watch . --project
```

On Linux or macOS, as a non-root user, in a project whose `camunda.json` holds
`{ "deployResources": ["c/x.bpmn", "@(a/b|c)/x.bpmn"] }` with process files
`a/b/x.bpmn` and `c/x.bpmn` (the split extglob pattern makes the selection
walk the whole project), first create an unreadable folder with
`mkdir -p locked && chmod 000 locked`. Then start the watch: at startup the
output shows `⚠️  Skipping` for `locked/` once and the deployment of the
selected files succeeds. Change `c/x.bpmn` and save it: the redeploy shows
`Deployment successful` without repeating the skip warning. Restore the folder
afterwards with `chmod 755 locked`.

### manual: names with terminal control sequences

On Linux or macOS, create a process file whose name carries an escape
sequence, for example
`touch "$(printf 'a\033]0;pwned\007b.bpmn')"` (with valid BPMN content), then:

```sh
c8 watch .
```

Change and save the file. The terminal title does not change and the output
shows `Change detected: ab.bpmn` and the deployed-resources table with
`ab.bpmn`. Run `c8 deploy .` in the same folder: its table shows `ab.bpmn` too.
With `--json`, the messages keep the real name, with the control characters
JSON-escaped (`\u001b`, `\u0007`).
