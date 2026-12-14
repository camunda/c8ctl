---
tenant: t-session
---

# Cluster variable commands: argument errors and dry runs

The checks of the cluster variable commands that need no cluster: the
`--value` and `--metadata` JSON rules, the enum flags, a missing name, and the
global and tenant requests `--dry-run` shows. Every command here fails before
it sends a request, or only previews it.

Prerequisites: none (no cluster is contacted). The session tenant is
`t-session`, to show that cluster variable commands ignore it.

## Argument errors

### --value is required

```sh
c8 create cluster-variable C8CTL_SCN_X
```

exit: 1

```expect contains stderr
--value is required
```

### --value must be valid JSON

```sh
c8 create cluster-variable C8CTL_SCN_X --value=nope
```

exit: 1

```expect contains stderr
Invalid JSON for --value
```

```expect contains stderr
--value @value.json
```

### --value must be a JSON object

```sh
c8 update cluster-variable C8CTL_SCN_X --value='[1]'
```

exit: 1

```expect contains stderr
--value must be a JSON object (not an array)
```

### --metadata values must be strings or numbers

```sh
c8 create cluster-variable C8CTL_SCN_X --value='{}' --metadata='{"a":{"b":1}}'
```

exit: 1

```expect contains stderr
--metadata value for key 'a' must be a string or number
```

### --kind is checked

```sh
c8 create cluster-variable C8CTL_SCN_X --value='{}' --kind=TEXT
```

exit: 1

```expect contains stderr
Invalid --kind "TEXT". Valid values: JSON, SECRET_REFERENCE
```

### --scope is checked

```sh
c8 search cluster-variables --scope=LOCAL
```

exit: 1

```expect contains stderr
Invalid --scope "LOCAL". Valid values: GLOBAL, TENANT
```

### A name is required

```sh
c8 get cluster-variable
```

exit: 1

```expect contains stderr
Cluster variable name required. Usage: c8 get cluster-variable <name>
```

### delete without a name is an error

```sh
c8 delete cluster-variable
```

exit: 1

```expect contains stderr
Cluster variable name required. Usage: c8 delete cluster-variable <name>
```

## Dry runs

### Without --tenantId the scope is global

```sh
c8 get cluster-variable C8CTL_SCN_X --dry-run
```

```expect json
{"dryRun": true, "method": "GET", "url": "http://test-cluster/v2/cluster-variables/global/C8CTL_SCN_X"}
```

### The session tenant is not used for delete

```sh
c8 delete cluster-variable C8CTL_SCN_X --dry-run
```

```expect json
{"dryRun": true, "method": "DELETE", "url": "http://test-cluster/v2/cluster-variables/global/C8CTL_SCN_X"}
```

### --tenantId selects the tenant scope

```sh
c8 update cluster-variable C8CTL_SCN_X --tenantId=t1 --value='{"a":1}' --metadata='{"rev":2}' --dry-run
```

```expect json
{"dryRun": true, "method": "PUT", "url": "http://test-cluster/v2/cluster-variables/tenants/t1/C8CTL_SCN_X", "body": {"value": {"a": 1}, "metadata": {"rev": 2}}}
```

### Search sends every filter

```sh
c8 search cluster-variables --name="C8*" --value="*eu*" --scope=TENANT --tenantId=t1 --kind=JSON --fullValue --dry-run
```

```expect json
{"dryRun": true, "url": "http://test-cluster/v2/cluster-variables/search?truncateValues=false", "body": {"filter": {"name": {"$like": "C8*"}, "value": {"$like": "*eu*"}, "scope": "TENANT", "tenantId": "t1", "kind": "JSON"}}}
```

## Date filters

Cluster variables have no date field, but `list` and `search` accept
`--between` and `--dateField` and silently send the request without a filter:
a known bug, https://github.com/camunda/c8ctl/issues/1248. Until it is fixed
these steps are checked by hand.

### manual: list cluster-variables rejects a date filter (known bug #1248)

```sh
c8 list cluster-variables --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that cluster variables cannot be
filtered by date (or at least warns that `--between` is ignored). Today it
lists every variable: https://github.com/camunda/c8ctl/issues/1248.

### manual: search cluster-variables rejects a date filter (known bug #1248)

```sh
c8 search cluster-variables --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that cluster variables cannot be
filtered by date (or at least warns that `--between` is ignored). Today it
lists every variable: https://github.com/camunda/c8ctl/issues/1248.
