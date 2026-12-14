---
cluster: true
camunda: 8.9
---

# Tenant-scoped cluster variables

With `--tenantId`, a cluster variable command works on that tenant's scope
instead of the global one. A global and a tenant variable may share a name.
The scenario creates a tenant variable for the default tenant `<default>`
next to a global one of the same name, shows that each scope keeps its own
value, updates and deletes the tenant variable.

Prerequisites: a disposable Camunda 8.9+ cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). No variable `C8CTL_SCN_TENANT` may exist yet, in any
scope.

## Create

### Create a tenant variable

```sh
c8 create cluster-variable C8CTL_SCN_TENANT --tenantId="<default>" --value='{"owner":"tenant"}'
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_TENANT' created (tenant '<default>')
```

### Create a global variable of the same name

```sh
c8 create cluster-variable C8CTL_SCN_TENANT --value='{"owner":"global"}' --json
```

```expect json stderr
{"status": "success", "message": "Cluster variable 'C8CTL_SCN_TENANT' created (global)"}
```

## Read

### Get the tenant variable

```sh
c8 get cluster-variable C8CTL_SCN_TENANT --tenantId="<default>" --json
```

retry: 60s

```expect json
{"name": "C8CTL_SCN_TENANT", "scope": "TENANT", "tenantId": "<default>", "value": "{{*}}tenant{{*}}"}
```

### Get without --tenantId reads the global one

```sh
c8 get cluster-variable C8CTL_SCN_TENANT --json
```

retry: 60s

```expect json
{"name": "C8CTL_SCN_TENANT", "scope": "GLOBAL", "value": "{{*}}global{{*}}"}
```

### Search the tenant's scope

```sh
c8 search cluster-variables --name=C8CTL_SCN_TENANT --scope=TENANT --tenantId="<default>" --json
```

retry: 60s

```expect json
[{"Name": "C8CTL_SCN_TENANT", "Scope": "TENANT", "Tenant ID": "<default>"}]
```

```expect not-contains
GLOBAL
```

### A tenant without the variable has none

```sh
c8 get cluster-variable C8CTL_SCN_TENANT --tenantId=c8ctl-scn-no-such-tenant
```

exit: 1

```expect contains stderr
Failed to get cluster variable
```

## Update

### Update the tenant variable

```sh
c8 update cluster-variable C8CTL_SCN_TENANT --tenantId="<default>" --value='{"owner":"tenant","rev":2}'
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_TENANT' updated (tenant '<default>')
```

### The tenant variable has the new value

```sh
c8 get cluster-variable C8CTL_SCN_TENANT --tenantId="<default>" --json
```

retry: 60s

```expect json
{"scope": "TENANT", "value": "{{*}}rev{{*}}"}
```

### The global variable is unchanged

```sh
c8 get cluster-variable C8CTL_SCN_TENANT --json
```

```expect json
{"scope": "GLOBAL", "value": "{{*}}global{{*}}"}
```

```expect not-contains
rev
```

## Delete

### Delete the tenant variable

```sh
c8 delete cluster-variable C8CTL_SCN_TENANT --tenantId="<default>"
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_TENANT' deleted (tenant '<default>')
```

### The tenant variable is gone

```sh
c8 get cluster-variable C8CTL_SCN_TENANT --tenantId="<default>"
```

retry: 60s
exit: 1

```expect contains stderr
Failed to get cluster variable
```

### Delete the global variable

```sh
c8 delete cluster-variable C8CTL_SCN_TENANT
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_TENANT' deleted (global)
```
