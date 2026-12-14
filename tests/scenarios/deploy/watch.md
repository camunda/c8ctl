---
fixtures: deploy-scenario
---

# c8 watch

`c8 watch [path...]` (alias `c8 w`) deploys files when they change. It keeps
running until stopped with Ctrl+C, so the watch loop itself is checked by a
person; the argument errors, which end the command, are automated.

A failed deployment does not stop the watcher: a rejected file
(`INVALID_ARGUMENT`, e.g. invalid BPMN) is reported and watching goes on.
`--force` keeps it going after every other deployment error too.

Prerequisites: none for the automated steps. The manual steps need a cluster
(`CAMUNDA_BASE_URL`) and the fixture directory `deploy-scenario` (see
`deploy-local.md`).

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
running. Without `--force` the same error ends the watcher with exit code 1.

### manual: --extensions watches more file types

```sh
c8 watch deploy-scenario --extensions .md
```

Changing the content of `notes.md` now triggers a deployment of it (the cluster accepts or
rejects it as a generic resource).

### manual: --all-extensions watches every server-supported type

```sh
c8 watch deploy-scenario --all-extensions
```

Changing the content of `notes.md` triggers a deployment, as with `--extensions .md`.

### manual: --project watches the whole project

```sh
c8 watch sub-folder --project
```

Run it in a project with a `camunda.json` at its root: a change anywhere in the
project deploys the whole project root, not only `sub-folder`.
