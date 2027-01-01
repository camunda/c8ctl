# Deprecated search forms

`search` for process instances, process definitions, user tasks, incidents,
jobs and users is deprecated in favour of `list`, which takes the same flags.
The old forms still work: they print one notice on stderr naming the command
to use instead, and send the same request as that command. They have none of
the default filters of `list`, so their notices name `--state=any` (process
instances, user tasks, incidents, jobs) and `--allVersions` (process
definitions). This scenario uses `--dry-run`, so it needs no cluster.

### search pi prints a notice on stderr and sends the list pi --state=any request

```sh
c8 search pi --id "order*" --dry-run
```

```expect contains stderr
'c8ctl search process-instance' is deprecated and will be removed in the next major version. Use 'c8ctl list pi --state=any' with the same flags instead.
```

```expect json
{"dryRun": true, "command": "list process-instances", "method": "POST", "url": "http://test-cluster/v2/process-instances/search", "body": {"filter": {"tenantId": "<default>", "processDefinitionId": {"$like": "order*"}}}}
```

### list pi --state=any sends the same request without a notice

```sh
c8 list pi --state=any --id "order*" --dry-run
```

```expect not-contains stderr
deprecated
```

```expect json
{"dryRun": true, "command": "list process-instances", "method": "POST", "url": "http://test-cluster/v2/process-instances/search", "body": {"filter": {"tenantId": "<default>", "processDefinitionId": {"$like": "order*"}}}}
```

### search jobs names list jobs --state=any

```sh
c8 search jobs --type "*service*" --dry-run
```

```expect contains stderr
Use 'c8ctl list jobs --state=any' with the same flags instead.
```

```expect json
{"command": "list jobs", "url": "http://test-cluster/v2/jobs/search", "body": {"filter": {"tenantId": "<default>", "type": {"$like": "*service*"}}}}
```

```expect not-contains
"state"
```

### search vars prints no notice

```sh
c8 search vars --name orderId --dry-run
```

```expect not-contains stderr
deprecated
```

### search pd names list pd --newest --allVersions

```sh
c8 search pd --name "*order*" --dry-run
```

```expect contains stderr
Use 'c8ctl list pd --newest --allVersions' with the same flags instead.
```

```expect json
{"command": "list process-definitions", "url": "http://test-cluster/v2/process-definitions/search"}
```

```expect not-contains
isLatestVersion
```

### search ut names list ut --state=any

```sh
c8 search ut --assignee demo --dry-run
```

```expect contains stderr
Use 'c8ctl list ut --state=any' with the same flags instead.
```

```expect json
{"command": "list user-tasks", "url": "http://test-cluster/v2/user-tasks/search", "body": {"filter": {"tenantId": "<default>", "assignee": "demo"}}}
```

### search inc names list inc --state=any

```sh
c8 search inc --errorType JOB_NO_RETRIES --dry-run
```

```expect contains stderr
Use 'c8ctl list inc --state=any' with the same flags instead.
```

```expect json
{"command": "list incidents", "url": "http://test-cluster/v2/incidents/search", "body": {"filter": {"tenantId": "<default>", "errorType": "JOB_NO_RETRIES"}}}
```

```expect not-contains
"state"
```

### search users names list users

```sh
c8 search users --username demo --dry-run
```

```expect contains stderr
Use 'c8ctl list users' with the same flags instead.
```

```expect json
{"command": "list users", "url": "http://test-cluster/v2/users/search", "body": {"filter": {"username": "demo"}}}
```
