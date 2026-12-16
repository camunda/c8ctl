---
cluster: true
fixtures: simple.bpmn
---

# List, search and get process definitions

After a deployment, the definition shows up in `list pd` and `search pd`, and
`get pd` reads it (or its BPMN XML) by key. Searches are eventually
consistent, so the steps that read the search index retry.

Prerequisites: a disposable cluster. The fixture `simple.bpmn` (process ID
`simple-process`, no name) is copied into the working directory.

Suspending and resuming definitions needs Camunda 8.11+ (see the manual steps
at the end); the requests are checked in `definitions-dry-run.md`.

The integration matrix runs this file on Camunda 8.8, 8.9 and 8.10
(https://github.com/camunda/c8ctl/issues/1290).

### Deploy the process and capture its definition key

```sh
c8 deploy simple.bpmn --json
```

capture: pdKey = json:0.Key

```expect json
[{"ID": "simple-process", "Type": "Process"}]
```

### list pd shows the definition

```sh
c8 list pd
```

retry: 60s

```expect contains
simple-process
```

### list pd --json returns the rows as JSON

`--all`, `--sortBy`, `--desc` and `--limit` shape the rows.

```sh
c8 list pd --all --sortBy Version --desc --limit 1000 --json
```

retry: 60s

```expect json
[{"Key": "{{pdKey}}", "Process ID": "simple-process"}]
```

### list pd --asc sorts ascending

```sh
c8 list pd --sortBy Key --asc
```

```expect contains
{{pdKey}}
```

### search pd by process ID

```sh
c8 search pd --bpmnProcessId simple-process
```

retry: 60s

```expect contains
Searching Process Definitions where 'Process Definition ID' = "simple-process"
```

```expect contains
{{pdKey}}
```

```expect contains
Found
```

### search pd by key returns that definition as JSON

```sh
c8 search pd --processDefinitionId simple-process --key {{pdKey}} --json
```

retry: 60s

```expect json
[{"Key": "{{pdKey}}", "Process ID": "simple-process"}]
```

### search pd --iid matches the process ID in any case

```sh
c8 search pd --iid SIMPLE-PROCESS --sortBy Version --asc --limit 50
```

retry: 60s

```expect contains
simple-process
```

### search pd --id with --desc

```sh
c8 search pd --id simple-process --sortBy Version --desc
```

```expect contains
simple-process
```

### search pd finds nothing for an unknown process ID

```sh
c8 search pd --processDefinitionId c8ctl-scenario-no-such-process
```

```expect contains
No process definitions found matching the criteria
```

### search pd --name and --iname filter by name

`simple-process` has no name, so a name filter does not match it.

```sh
c8 search pd --id simple-process --name "Simple*"
```

```expect contains
No process definitions found matching the criteria
```

### search pd --iname

```sh
c8 search pd --id simple-process --iname "*simple*"
```

```expect contains
No process definitions found matching the criteria
```

### search pd warns about an unknown sort column

```sh
c8 search pd --id simple-process --sortBy Nope
```

retry: 60s

```expect contains stderr
Column 'Nope' not found in output.
```

### get pd reads the definition by key

```sh
c8 get pd {{pdKey}} --json
```

retry: 60s

```expect json
{"processDefinitionKey": "{{pdKey}}", "processDefinitionId": "simple-process"}
```

### get pd --xml prints the BPMN XML

```sh
c8 get pd {{pdKey}} --xml
```

retry: 60s

```expect contains
<bpmn:process id="simple-process"
```

### get pd fails for an unknown key

```sh
c8 get pd 1
```

exit: 1

```expect contains stderr
✗ Failed to get process definition
```

### manual: suspend and resume a definition (Camunda 8.11+)

On a Camunda 8.11+ cluster, with `simple-user-task.bpmn` deployed:

```sh
c8 suspend pd --processDefinitionId simple-user-task --includeProcessInstances
```

The output lists each version with its outcome, and prints a batch operation
key for the running instances. `c8 create pi --id simple-user-task` is then
rejected until `c8 resume pd --processDefinitionId simple-user-task` runs.
