---
cluster: true
---

# Roles

`c8 create|get|list|search|delete role` manage the roles of a cluster.
The scenario creates two roles, reads them back with `get`, `list` and
`search` (text and `--json`), checks the error paths a user hits (an unknown
role, a duplicate, a missing ID) and deletes them again.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The roles `c8ctl-scn-role-a` and `c8ctl-scn-role-b` must not exist yet; the
scenario removes them at the end.

## Create

### Create a role

```sh
c8 create role --roleId=c8ctl-scn-role-a --name="Scenario Role A"
```

```expect contains
✓ Role 'Scenario Role A' created
```

### Create a second role, with JSON output

In JSON mode the success message is a JSON line on stderr.

```sh
c8 create role --roleId=c8ctl-scn-role-b --name="Scenario Role B" --json
```

```expect json stderr
{"status": "success", "message": "Role 'Scenario Role B' created"}
```

### Creating the same role again is rejected

```sh
c8 create role --roleId=c8ctl-scn-role-a --name="Scenario Role A"
```

exit: 1

```expect contains stderr
Failed to create role
```

### Creating a role without a name is an error

```sh
c8 create role --roleId=c8ctl-scn-role-c
```

exit: 1

```expect contains stderr
--name is required
```

## Read

### Get a role by ID

Reads are eventually consistent, so the step is retried until the role is
visible.

```sh
c8 get role c8ctl-scn-role-a --json
```

retry: 60s

```expect json
{"roleId": "c8ctl-scn-role-a", "name": "Scenario Role A"}
```

### Get without an ID is an error

```sh
c8 get role
```

exit: 1

```expect contains stderr
Role ID required. Usage: c8 get role <roleId>
```

### Get an unknown role fails

```sh
c8 get role c8ctl-scn-no-such-role
```

exit: 1

```expect contains stderr
Failed to get role
```

### List roles shows both

```sh
c8 list roles --all
```

retry: 60s

```expect contains
c8ctl-scn-role-a
```

```expect contains
c8ctl-scn-role-b
```

### List roles with a limit, as JSON

```sh
c8 list roles --limit=1 --json
```

```expect json
[{"Role ID": "{{*}}"}]
```

```expect json-length
1
```

### List roles sorted descending

`--sortBy` sorts the table by one of its columns.

```sh
c8 list roles --sortBy="Role ID" --desc
```

```expect contains
c8ctl-scn-role-b{{*}}c8ctl-scn-role-a
```

### Search roles by ID

```sh
c8 search roles --roleId=c8ctl-scn-role-a --json
```

retry: 60s

```expect json
[{"Role ID": "c8ctl-scn-role-a", "Name": "Scenario Role A"}]
```

```expect not-contains
c8ctl-scn-role-b
```

### Search roles by name

```sh
c8 search roles --name="Scenario Role B"
```

```expect contains
c8ctl-scn-role-b
```

```expect not-contains
c8ctl-scn-role-a
```

### Search roles sorted ascending with a limit

```sh
c8 search roles --sortBy="Role ID" --asc --limit=50
```

```expect contains
c8ctl-scn-role-a{{*}}c8ctl-scn-role-b
```

### Search with no match says so

```sh
c8 search roles --roleId=c8ctl-scn-no-such-role
```

```expect contains
No roles found
```

### List roles sorted ascending

```sh
c8 list roles --sortBy="Role ID" --asc
```

```expect contains
c8ctl-scn-role-a{{*}}c8ctl-scn-role-b
```

### Search roles sorted descending

```sh
c8 search roles --sortBy="Role ID" --desc --limit=50
```

```expect contains
c8ctl-scn-role-b{{*}}c8ctl-scn-role-a
```

## Delete

### Delete the first role

```sh
c8 delete role c8ctl-scn-role-a
```

```expect contains
✓ Role 'c8ctl-scn-role-a' deleted
```

### Delete the second role

```sh
c8 delete role c8ctl-scn-role-b
```

```expect contains
✓ Role 'c8ctl-scn-role-b' deleted
```

### The deleted role is gone

```sh
c8 get role c8ctl-scn-role-a
```

retry: 60s
exit: 1

```expect contains stderr
Failed to get role
```

### Deleting an unknown role fails

```sh
c8 delete role c8ctl-scn-no-such-role
```

exit: 1

```expect contains stderr
Failed to delete role
```
