---
profile: tenanted http://tenanted.example.com/v2
---

# The active tenant

`c8 use tenant <id>` sets the tenant every following command uses, until it
is cleared with `c8 use tenant --none`. Without an active tenant, commands
use the `<default>` tenant (or the profile's default tenant). The tenant a
command uses shows in the request body that `--dry-run` prints.

Prerequisites: none (no cluster is contacted). The scenario has one profile,
`tenanted`.

### Without an active tenant, the default tenant is used

```sh
c8 list pi --dry-run
```

```expect json
{"body": {"filter": {"tenantId": "<default>"}}}
```

### Set the active tenant

```sh
c8 use tenant tenant-a
```

```expect contains
Now using tenant: tenant-a
```

### Commands use the active tenant

```sh
c8 list pi --dry-run
```

```expect json
{"body": {"filter": {"tenantId": "tenant-a"}}}
```

### The active tenant also applies with another profile

```sh
c8 list pi --profile tenanted --dry-run
```

```expect json
{"url": "http://tenanted.example.com/v2/process-instances/search", "body": {"filter": {"tenantId": "tenant-a"}}}
```

### As JSON, setting the tenant reports success

```sh
c8 use tenant tenant-b --json
```

```expect contains stderr
{"status":"success","message":"Now using tenant: tenant-b"}
```

### The last tenant set wins

```sh
c8 list pi --dry-run
```

```expect json
{"body": {"filter": {"tenantId": "tenant-b"}}}
```

### A tenant id is required

```sh
c8 use tenant
```

exit: 1

```expect contains stderr
Tenant ID required. Usage: c8 use tenant <tenantId> (or --none to clear)
```

### Clear the active tenant

```sh
c8 use tenant --none
```

```expect contains
Session tenant cleared
```

### Commands use the default tenant again

```sh
c8 list pi --dry-run
```

```expect json
{"body": {"filter": {"tenantId": "<default>"}}}
```

### CAMUNDA_DEFAULT_TENANT_ID applies without an active tenant

```sh
CAMUNDA_DEFAULT_TENANT_ID=env-tenant c8 list pi --dry-run
```

```expect json
{"body": {"filter": {"tenantId": "env-tenant"}}}
```
