---
cluster: true
fixtures: runtime
---

# User tasks

Work on a user task from the command line: find it, assign it, unassign it,
change it, and complete it with variables so the process finishes.
`c8 list user-task --state any`, `c8 list user-task` and `c8 complete user-task` are
curated commands; assigning, unassigning and updating a task go through the
generated `c8 cluster-api user-task …` commands.

Prerequisites: a disposable cluster. `runtime/runtime-user-task.bpmn`
(process `scenario-runtime-user-task`) has one Camunda user task, `Review`
(element `review`). Searches are eventually consistent, so the steps that read
them retry.

The integration matrix runs this file on Camunda 8.8, 8.9 and 8.10
(https://github.com/camunda/c8ctl/issues/1290).

## Find the task

### Run starts an instance

```sh
c8 run runtime/runtime-user-task.bpmn
```

capture: piKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### Search finds the open task of the instance

```sh
c8 list ut --processInstanceKey {{piKey}} --elementId review --state CREATED --json
```

retry: 60s
capture: taskKey = json:0.Key

```expect json
[{"Name": "Review", "State": "CREATED", "Assignee": "(unassigned)", "Process Instance": "{{piKey}}"}]
```

## Assign, unassign and update

### Assign the task

```sh
c8 cluster-api user-task assign {{taskKey}} --body '{"assignee":"scenario-user"}'
```

```expect contains
succeeded
```

### Search finds it by its assignee

```sh
c8 list user-task --state any --processInstanceKey {{piKey}} --assignee scenario-user --json
```

retry: 60s

```expect json
[{"Key": "{{taskKey}}", "Assignee": "scenario-user"}]
```

### list user-task shows the assigned task

```sh
c8 list ut --assignee scenario-user --json
```

retry: 60s

```expect json
[{"Key": "{{taskKey}}", "Assignee": "scenario-user", "State": "CREATED"}]
```

### Unassign the task

```sh
c8 cluster-api user-task unassign {{taskKey}}
```

```expect contains
succeeded
```

### The task is unassigned again

```sh
c8 list ut --state any --processInstanceKey {{piKey}} --json
```

retry: 60s

```expect json
[{"Key": "{{taskKey}}", "Assignee": "(unassigned)"}]
```

### Update the task's priority

```sh
c8 cluster-api user-task update {{taskKey}} --body '{"changeset":{"priority":80}}'
```

```expect contains
succeeded
```

### The task has the new priority

```sh
c8 cluster-api user-task get {{taskKey}}
```

retry: 60s

```expect json
{"userTaskKey": "{{taskKey}}", "priority": 80}
```

## Complete the task

### Complete it with a variable

```sh
c8 complete ut {{taskKey}} --variables '{"approved":true}'
```

```expect contains
✓ User task {{taskKey}} completed
```

### The task is completed

```sh
c8 list ut --processInstanceKey {{piKey}} --state COMPLETED --json
```

retry: 60s

```expect json
[{"Key": "{{taskKey}}", "State": "COMPLETED"}]
```

### The variable reached the process

```sh
c8 search variable --processInstanceKey {{piKey}} --name approved --json
```

retry: 60s

```expect json
[{"Name": "approved", "Value": "true"}]
```

### The instance completes

```sh
c8 get pi {{piKey}} --json
```

retry: 60s

```expect json
{"processInstanceKey": "{{piKey}}", "state": "COMPLETED"}
```

## Errors

### A completed task cannot be completed again

```sh
c8 complete user-task {{taskKey}}
```

exit: 1

```expect contains stderr
✗ Failed to complete
```
