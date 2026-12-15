# c8 setup

`c8 setup` is the guided first-run setup: local cluster, Desktop Modeler, the
Rocket Launch example, AI assistant skills and MCP servers. `--json` and
`--dry-run` print the plan; `--remove` previews and removes what setup
installed.

Prerequisites: none for the automated steps; they only print plans and
previews. The manual steps download and start a local cluster.

## Phase 1: plan

### The default plan

```sh
c8 setup --dry-run
```

```expect json
{"dryRun": true, "command": "setup", "preview": true, "blueprint": "rocket-launch", "components": [{"id": "cluster", "selected": true}, {"id": "modeler", "selected": true}, {"id": "docs-mcp", "selected": false}]}
```

### --no-modeler skips the Modeler step

```sh
c8 setup --no-modeler --dry-run
```

```expect json
{"components": [{"id": "modeler", "selected": false}], "steps": [{"title": "Install Desktop Modeler", "status": "skipped"}]}
```

### --docs-mcp adds the docs server

```sh
c8 setup --docs-mcp --dry-run
```

```expect json
{"components": [{"id": "docs-mcp", "selected": true}], "steps": [{"title": "Configure the docs MCP server", "status": "planned"}]}
```

### --modeler selects the Modeler step

```sh
c8 setup --modeler --dry-run
```

```expect json
{"components": [{"id": "modeler", "selected": true}]}
```

### Without a terminal or --yes nothing is installed

```sh
c8 setup
```

```expect contains
Nothing was installed. Run "c8ctl setup --yes" to set everything up
```

## Phase 2: removal preview

### Removal preview

The inventory depends on what runs on the machine (a local cluster is
found), so only the preview's shape is checked.

```sh
c8 setup --remove --dry-run
```

```expect json
{"dryRun": true, "command": "setup", "action": "remove"}
```

### Without --yes nothing is removed

The inventory depends on what runs on the machine (a local cluster is
found), so only the confirmation is checked.

```sh
c8 setup --remove
```

```expect contains
Nothing was removed.
```

## Phase 3: error handling

### --remove cannot be combined with component flags

```sh
c8 setup --remove --modeler
```

exit: 1

```expect contains stderr
--remove cannot be combined with --modeler, --no-modeler, or --docs-mcp.
```

## Phase 4: the wizard

### manual: Interactive setup

```sh
c8 setup
```

The wizard lists what is already installed, lets you choose components, and
runs each step with a `[SUCCESS]`, `[REUSED]`, `[WARNING]`, `[ERROR]` or
`[SKIPPED]` result. A browser opens when the local cluster is healthy. The
summary and "What's next" list skipped work.

### manual: Unattended setup

```sh
c8 setup --yes
```

Every default component is set up without prompts; the Rocket Launch process
is deployed and an instance started. Exit code 0.

### manual: Remove everything setup installed

```sh
c8 setup --remove --yes
```

The local cluster is stopped and purged, and setup's MCP entries, skills,
Modeler and blueprint files are removed. Exit code 0.

### manual: A malformed download mirror never prints its credentials

```sh
C8CTL_C8RUN_DOWNLOAD_URL='qauser:topsecret@127.0.0.1:9/' C8CTL_MODELER_DOWNLOAD_URL='qauser:topsecret@127.0.0.1:9/' c8 setup --yes
```

Run this only in a disposable environment: `--yes` answers every prompt, so
setup continues after the failed check and runs the remaining eligible steps
(it may create blueprint files or install skills). The C8Run mirror check
reports `✗` with "URL must start with http:// or https://"; the Modeler
reachability check reports `✗` with "Cannot reach (invalid URL)". The C8Run
and Modeler steps then fail with an invalid-URL diagnostic. Neither
`qauser` nor `topsecret` appears anywhere in the output.

### manual: A mirror with credentials in its path never prints them

```sh
C8CTL_C8RUN_DOWNLOAD_URL='http://127.0.0.1:9\qauser:topsecret@evil.example/x' c8 setup --yes
```

Run this only in a disposable environment: `--yes` answers every prompt, so
setup does not stop after the diagnostic. Only the C8Run mirror is overridden,
so other steps (Modeler included) download and install normally. The C8Run
prerequisite step reports the mirror as invalid ("URL must start with http://
or https://" or another URL problem); neither `qauser` nor `topsecret` appears
anywhere in the output, and no request is sent to the mirror.
