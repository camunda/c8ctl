---
cluster: true
camunda: 8.9
---

# Global cluster variables

Cluster variables are JSON objects stored in the cluster that every process
can read. Without `--tenantId` a cluster variable command works on the
**global** scope (the session tenant is never used). The scenario creates a
global variable, reads it with `get`, `list` and `search` (text and
`--json`), updates its value, checks the error paths a user hits and deletes
it again.

Prerequisites: a disposable Camunda 8.9+ cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`; Camunda 8.8 has no cluster variables). The global
variables `C8CTL_SCN_GLOBAL` and `C8CTL_SCN_GLOBAL_B` must not exist yet;
no other global variable name may start with `C8CTL_SCN_GLOBAL`.

## Create

### Create a global variable

```sh
c8 create cluster-variable C8CTL_SCN_GLOBAL --value='{"region":"eu-west","replicas":3}'
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_GLOBAL' created (global)
```

### Creating it again is rejected

```sh
c8 create cluster-variable C8CTL_SCN_GLOBAL --value='{"region":"eu-west"}'
```

exit: 1

```expect contains stderr
Failed to create cluster variable
```

### Create a second global variable, for the sort checks

```sh
c8 create cluster-variable C8CTL_SCN_GLOBAL_B --value='{"region":"eu-west"}'
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_GLOBAL_B' created (global)
```

## Read

### Get the variable with its full value

The value is the stored JSON, as a string.

```sh
c8 get cluster-variable C8CTL_SCN_GLOBAL --json
```

retry: 60s

```expect json
{"name": "C8CTL_SCN_GLOBAL", "scope": "GLOBAL", "value": "{{*}}eu-west{{*}}"}
```

### Get an unknown variable fails

```sh
c8 get cluster-variable C8CTL_SCN_NO_SUCH_VARIABLE
```

exit: 1

```expect contains stderr
Failed to get cluster variable
```

### List cluster variables shows it

```sh
c8 list cluster-variables --all
```

retry: 60s

```expect contains
C8CTL_SCN_GLOBAL
```

### List cluster variables sorted, with a limit, as JSON

```sh
c8 list cluster-variables --sortBy=Name --asc --limit=100 --json
```

retry: 60s

```expect json
[{"Name": "C8CTL_SCN_GLOBAL", "Scope": "GLOBAL"}, {"Name": "C8CTL_SCN_GLOBAL_B", "Scope": "GLOBAL"}]
```

### Search by name with a wildcard, global scope only

```sh
c8 search cluster-variables --name="C8CTL_SCN_GLOB*" --scope=GLOBAL --fullValue --json
```

retry: 60s

```expect json
[{"Name": "C8CTL_SCN_GLOBAL", "Scope": "GLOBAL", "Value": "{{*}}replicas{{*}}"}, {"Name": "C8CTL_SCN_GLOBAL_B", "Scope": "GLOBAL"}]
```

### Search by value, sorted, with a limit

```sh
c8 search cluster-variables --value="*eu-west*" --sortBy=Name --desc --limit=10
```

```expect contains
C8CTL_SCN_GLOBAL
```

### Search with no match says so

```sh
c8 search cluster-variables --name=C8CTL_SCN_NO_SUCH_VARIABLE
```

```expect contains
No cluster variables found
```

### List cluster variables sorted descending

```sh
c8 list cluster-variables --sortBy=Name --desc
```

```expect contains
C8CTL_SCN_GLOBAL
```

### Sorting ascending puts the first name first

`--sortBy` sorts the fetched rows in the CLI, after `--limit` has cut the
page, so the sort checks fetch both rows and match their order in the
output text.

```sh
c8 search cluster-variables --name="C8CTL_SCN_GLOBAL*" --scope=GLOBAL --sortBy=Name --asc --json
```

retry: 60s

```expect contains
C8CTL_SCN_GLOBAL"{{*}}C8CTL_SCN_GLOBAL_B"
```

### Sorting descending puts the last name first

```sh
c8 search cluster-variables --name="C8CTL_SCN_GLOBAL*" --scope=GLOBAL --sortBy=Name --desc --json
```

```expect contains
C8CTL_SCN_GLOBAL_B"{{*}}C8CTL_SCN_GLOBAL"
```

### A limit of 1 returns one row

```sh
c8 search cluster-variables --name="C8CTL_SCN_GLOBAL*" --scope=GLOBAL --limit=1 --json
```

```expect json-length
1
```

## Update

### Update the value

```sh
c8 update cluster-variable C8CTL_SCN_GLOBAL --value='{"region":"us-east","replicas":5}'
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_GLOBAL' updated (global)
```

### Get shows the new value

```sh
c8 get cluster-variable C8CTL_SCN_GLOBAL --json
```

retry: 60s

```expect json
{"name": "C8CTL_SCN_GLOBAL", "value": "{{*}}us-east{{*}}"}
```

### Updating an unknown variable fails

```sh
c8 update cluster-variable C8CTL_SCN_NO_SUCH_VARIABLE --value='{"a":1}'
```

exit: 1

```expect contains stderr
Failed to update cluster variable
```

## Delete

### Delete the variable

```sh
c8 delete cluster-variable C8CTL_SCN_GLOBAL
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_GLOBAL' deleted (global)
```

### Delete the second variable

```sh
c8 delete cluster-variable C8CTL_SCN_GLOBAL_B
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_GLOBAL_B' deleted (global)
```

### The deleted variable is gone

```sh
c8 get cluster-variable C8CTL_SCN_GLOBAL
```

retry: 60s
exit: 1

```expect contains stderr
Failed to get cluster variable
```

### Deleting an unknown variable fails

```sh
c8 delete cluster-variable C8CTL_SCN_NO_SUCH_VARIABLE
```

exit: 1

```expect contains stderr
Failed to delete cluster variable
```
