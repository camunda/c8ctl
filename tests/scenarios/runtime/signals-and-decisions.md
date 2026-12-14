---
cluster: true
fixtures: runtime
---

# Signals and decisions

c8ctl has no curated commands for signals and decisions: broadcasting a signal
and evaluating a decision go through the generated commands
`c8 cluster-api signal broadcast` and `c8 cluster-api decision evaluate`.

Prerequisites: a disposable cluster. `runtime/runtime-signal.bpmn` (process
`scenario-runtime-signal`) starts on the signal `scenario-runtime-signal` and
waits on a user task. `runtime/runtime-decision.dmn` has the decision
`scenario-runtime-decision`, which approves (`true`) amounts below 1000.

### Deploy the signal process and the decision

```sh
c8 deploy runtime/runtime-signal.bpmn runtime/runtime-decision.dmn
```

```expect contains
Deployment successful
```

```expect contains
scenario-runtime-decision
```

## Signals

### Broadcast the signal

```sh
c8 cluster-api signal broadcast --body '{"signalName":"scenario-runtime-signal"}'
```

```expect contains
signalKey
```

### The signal started an instance

```sh
c8 search pi --processDefinitionId scenario-runtime-signal --json
```

retry: 60s

```expect json
[{"Process ID": "scenario-runtime-signal", "State": "ACTIVE"}]
```

### A signal needs a name

```sh
c8 cluster-api signal broadcast --body '{}'
```

exit: 1

## Decisions

### Evaluate the decision for a small amount

```sh
c8 cluster-api decision evaluate --body '{"decisionDefinitionId":"scenario-runtime-decision","variables":{"amount":250}}'
```

retry: 30s

```expect json
{"decisionDefinitionId": "scenario-runtime-decision", "output": "true"}
```

### Evaluate the decision for a large amount

```sh
c8 cluster-api decision evaluate --body '{"decisionDefinitionId":"scenario-runtime-decision","variables":{"amount":5000}}'
```

```expect json
{"decisionDefinitionId": "scenario-runtime-decision", "output": "false"}
```

### An unknown decision fails

```sh
c8 cluster-api decision evaluate --body '{"decisionDefinitionId":"scenario-runtime-no-such-decision","variables":{}}'
```

exit: 1
