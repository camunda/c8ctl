---
cluster: true
---

# Tenants

`c8 create|get|list|search|delete tenant` manage the tenants of a cluster.
The scenario creates two tenants, reads them back with `get`, `list` and
`search` (text and `--json`), checks the error paths a user hits (an unknown
tenant, a duplicate, a missing ID) and deletes them again.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The tenants `c8ctl-scn-tenant-a` and `c8ctl-scn-tenant-b` must not exist yet; the
scenario removes them at the end.

## Create

### Create a tenant

```sh
c8 create tenant --tenantId=c8ctl-scn-tenant-a --name="Scenario Tenant A"
```

```expect contains
✓ Tenant 'c8ctl-scn-tenant-a' created
```

### Create a second tenant, with JSON output

In JSON mode the success message is a JSON line on stderr.

```sh
c8 create tenant --tenantId=c8ctl-scn-tenant-b --name="Scenario Tenant B" --json
```

```expect json stderr
{"status": "success", "message": "Tenant 'c8ctl-scn-tenant-b' created"}
```

### Creating the same tenant again is rejected

```sh
c8 create tenant --tenantId=c8ctl-scn-tenant-a --name="Scenario Tenant A"
```

exit: 1

```expect contains stderr
Failed to create tenant
```

### Creating a tenant without a name is an error

```sh
c8 create tenant --tenantId=c8ctl-scn-tenant-c
```

exit: 1

```expect contains stderr
--name is required
```

## Read

### Get a tenant by ID

Reads are eventually consistent, so the step is retried until the tenant is
visible.

```sh
c8 get tenant c8ctl-scn-tenant-a --json
```

retry: 60s

```expect json
{"tenantId": "c8ctl-scn-tenant-a", "name": "Scenario Tenant A"}
```

### Get without an ID is an error

```sh
c8 get tenant
```

exit: 1

```expect contains stderr
Tenant ID required. Usage: c8 get tenant <tenantId>
```

### Get an unknown tenant fails

```sh
c8 get tenant c8ctl-scn-no-such-tenant
```

exit: 1

```expect contains stderr
Failed to get tenant
```

### List tenants shows both

```sh
c8 list tenants --all
```

retry: 60s

```expect contains
c8ctl-scn-tenant-a
```

```expect contains
c8ctl-scn-tenant-b
```

### List tenants with a limit, as JSON

```sh
c8 list tenants --limit=1 --json
```

```expect json
[{"Tenant ID": "{{*}}"}]
```

```expect json-length
1
```

### List tenants sorted descending

`--sortBy` sorts the table by one of its columns.

```sh
c8 list tenants --sortBy="Tenant ID" --desc
```

```expect contains
c8ctl-scn-tenant-b{{*}}c8ctl-scn-tenant-a
```

### Search tenants by ID

```sh
c8 search tenants --tenantId=c8ctl-scn-tenant-a --json
```

retry: 60s

```expect json
[{"Tenant ID": "c8ctl-scn-tenant-a", "Name": "Scenario Tenant A"}]
```

```expect not-contains
c8ctl-scn-tenant-b
```

### Search tenants by name

```sh
c8 search tenants --name="Scenario Tenant B"
```

```expect contains
c8ctl-scn-tenant-b
```

```expect not-contains
c8ctl-scn-tenant-a
```

### Search tenants sorted ascending with a limit

```sh
c8 search tenants --sortBy="Tenant ID" --asc --limit=50
```

```expect contains
c8ctl-scn-tenant-a{{*}}c8ctl-scn-tenant-b
```

### Search with no match says so

```sh
c8 search tenants --tenantId=c8ctl-scn-no-such-tenant
```

```expect contains
No tenants found
```

### List tenants sorted ascending

```sh
c8 list tenants --sortBy="Tenant ID" --asc
```

```expect contains
c8ctl-scn-tenant-a{{*}}c8ctl-scn-tenant-b
```

### Search tenants sorted descending

```sh
c8 search tenants --sortBy="Tenant ID" --desc --limit=50
```

```expect contains
c8ctl-scn-tenant-b{{*}}c8ctl-scn-tenant-a
```

## Delete

### Delete the first tenant

```sh
c8 delete tenant c8ctl-scn-tenant-a
```

```expect contains
✓ Tenant 'c8ctl-scn-tenant-a' deleted
```

### Delete the second tenant

```sh
c8 delete tenant c8ctl-scn-tenant-b
```

```expect contains
✓ Tenant 'c8ctl-scn-tenant-b' deleted
```

### The deleted tenant is gone

```sh
c8 get tenant c8ctl-scn-tenant-a
```

retry: 60s
exit: 1

```expect contains stderr
Failed to get tenant
```

### Deleting an unknown tenant fails

```sh
c8 delete tenant c8ctl-scn-no-such-tenant
```

exit: 1

```expect contains stderr
Failed to delete tenant
```
