---
cluster: true
fixtures: runtime
---

# Variables

`c8 set variable` sets variables on an element instance (a process instance
key works too); `c8 search variable` finds them by name, value, scope and
process instance.

Prerequisites: a disposable cluster. `runtime/runtime-user-task.bpmn`
(process `scenario-runtime-user-task`) keeps the instance waiting on a user
task, so its variables can be changed. Searches are eventually consistent, so
the steps that read them retry.

The integration matrix runs this file on Camunda 8.8, 8.9 and 8.10
(https://github.com/camunda/c8ctl/issues/1290).

### Run starts an instance with a variable

```sh
c8 run runtime/runtime-user-task.bpmn --variables '{"orderId":"A-1"}'
```

capture: piKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### Search finds the variable; string values keep their JSON quotes

```sh
c8 search variable --processInstanceKey {{piKey}} --name orderId --json
```

retry: 60s

```expect json
[{"Name": "orderId", "Value": "\"A-1\"", "Process Instance": "{{piKey}}", "Scope Key": "{{piKey}}"}]
```

### Set variables on the process instance

```sh
c8 set variable {{piKey}} --variables '{"orderId":"A-2","amount":250}'
```

```expect contains
✓ Variables set on element instance {{piKey}}
```

### Search by value finds the new value

```sh
c8 search variable --processInstanceKey {{piKey}} --name orderId --value '"A-2"' --json
```

retry: 60s

```expect json
[{"Name": "orderId", "Value": "\"A-2\""}]
```

### Search by scope finds the new variable

```sh
c8 search variable --scopeKey {{piKey}} --name amount --json
```

retry: 60s

```expect json
[{"Name": "amount", "Value": "250"}]
```

### Set a local variable

```sh
c8 set variable {{piKey}} --variables '{"note":"checked"}' --local --json
```

```expect json stderr
{"status": "success", "message": "Variables set on element instance {{piKey}}"}
```

### The local variable is found case-insensitively

```sh
c8 search variable --processInstanceKey {{piKey}} --iname "NOTE" --json
```

retry: 60s

```expect json
[{"Name": "note", "Value": "\"checked\""}]
```

### A case-insensitive value pattern drops non-matching variables

```sh
c8 search variable --processInstanceKey {{piKey}} --ivalue "*CHECK*" --json
```

retry: 60s

```expect json
[{"Name": "note"}]
```

```expect not-contains
orderId
```

### Sorting ascending orders the names

The instance has the variables `amount`, `note` and `orderId`.

```sh
c8 search variable --processInstanceKey {{piKey}} --sortBy Name --asc --json
```

retry: 60s

```expect contains
"amount"{{*}}"note"{{*}}"orderId"
```

### Sorting descending reverses the order

```sh
c8 search variable --processInstanceKey {{piKey}} --sortBy Name --desc --json
```

retry: 60s

```expect contains
"orderId"{{*}}"note"{{*}}"amount"
```

### A limit caps the number of results

```sh
c8 search variable --processInstanceKey {{piKey}} --limit 1 --json
```

retry: 60s

```expect json
[{"Name": "{{*}}"}]
```

```expect not-contains
{{*}}"Name"{{*}}"Name"
```

### Setting variables on an unknown element instance fails

```sh
c8 set variable 2251799813685290 --variables '{"x":1}'
```

exit: 1

```expect contains stderr
✗ Failed to set variable
```

### Clean up: cancel the instance

```sh
c8 cancel pi {{piKey}}
```
