---
cluster: true
camunda: 8.9
fixtures: runtime
---

# Cross-resource search

`c8 search <text>` looks for one text in several resources at once: process
instances by business ID (Camunda 8.9+) or key, variables by exact value,
and user tasks, incidents, jobs, process definitions and element instances
by key when the text is a key. Text output has one table per resource with
matches; `--json` prints one object keyed by resource with an `errors` list.
At most 10 matches per resource are shown (`--limit` changes it).

Prerequisites: a disposable cluster running Camunda 8.9 or later (the
business ID filter). `runtime/runtime-user-task.bpmn` keeps the instance
waiting on a user task. Searches are eventually consistent, so the steps
that read them retry.

### Run starts an instance with a business ID and a variable

```sh
c8 run runtime/runtime-user-task.bpmn --businessId scenario-text-search-4711 --variables '{"orderRef":"scenario-text-ref-4711"}'
```

capture: piKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### The business ID finds the process instance

```sh
c8 search scenario-text-search-4711 --json
```

retry: 60s

```expect json
{"processInstances": [{"processInstanceKey": "{{piKey}}", "businessId": "scenario-text-search-4711"}], "variables": [], "errors": []}
```

### A variable value finds the variable

```sh
c8 search --text scenario-text-ref-4711 --limit 5 --json
```

retry: 60s

```expect json
{"variables": [{"name": "orderRef", "processInstanceKey": "{{piKey}}"}], "errors": []}
```

### The key finds the process instance

```sh
c8 search {{piKey}}
```

retry: 60s

```expect contains
Process instances (1)
```

### Nothing matches a text found nowhere

```sh
c8 search scenario-text-nothing-0000
```

```expect exact
```

```expect contains stderr
Nothing matches 'scenario-text-nothing-0000'.
```

### A likely typo of a resource name gets a hint

```sh
c8 search incidnet
```

```expect contains stderr
Did you mean 'c8ctl search incident'?
```

### Clean up: cancel the instance

```sh
c8 cancel pi {{piKey}}
```
