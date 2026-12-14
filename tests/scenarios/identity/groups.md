---
cluster: true
---

# Groups

`c8 create|get|list|search|delete group` manage the groups of a cluster.
The scenario creates two groups, reads them back with `get`, `list` and
`search` (text and `--json`), checks the error paths a user hits (an unknown
group, a duplicate, a missing ID) and deletes them again.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The groups `c8ctl-scn-group-a` and `c8ctl-scn-group-b` must not exist yet; the
scenario removes them at the end.

## Create

### Create a group

```sh
c8 create group --groupId=c8ctl-scn-group-a --name="Scenario Group A"
```

```expect contains
✓ Group 'Scenario Group A' created
```

### Create a second group, with JSON output

In JSON mode the success message is a JSON line on stderr.

```sh
c8 create group --groupId=c8ctl-scn-group-b --name="Scenario Group B" --json
```

```expect json stderr
{"status": "success", "message": "Group 'Scenario Group B' created"}
```

### Creating the same group again is rejected

```sh
c8 create group --groupId=c8ctl-scn-group-a --name="Scenario Group A"
```

exit: 1

```expect contains stderr
Failed to create group
```

### Creating a group without a name is an error

```sh
c8 create group --groupId=c8ctl-scn-group-c
```

exit: 1

```expect contains stderr
--name is required
```

## Read

### Get a group by ID

Reads are eventually consistent, so the step is retried until the group is
visible.

```sh
c8 get group c8ctl-scn-group-a --json
```

retry: 60s

```expect json
{"groupId": "c8ctl-scn-group-a", "name": "Scenario Group A"}
```

### Get without an ID is an error

```sh
c8 get group
```

exit: 1

```expect contains stderr
Group ID required. Usage: c8 get group <groupId>
```

### Get an unknown group fails

```sh
c8 get group c8ctl-scn-no-such-group
```

exit: 1

```expect contains stderr
Failed to get group
```

### List groups shows both

```sh
c8 list groups --all
```

retry: 60s

```expect contains
c8ctl-scn-group-a
```

```expect contains
c8ctl-scn-group-b
```

### List groups with a limit, as JSON

```sh
c8 list groups --limit=1 --json
```

```expect json
[{"Group ID": "{{*}}"}]
```

```expect json-length
1
```

### List groups sorted descending

`--sortBy` sorts the table by one of its columns.

```sh
c8 list groups --sortBy="Group ID" --desc
```

```expect contains
c8ctl-scn-group-b{{*}}c8ctl-scn-group-a
```

### Search groups by ID

```sh
c8 search groups --groupId=c8ctl-scn-group-a --json
```

retry: 60s

```expect json
[{"Group ID": "c8ctl-scn-group-a", "Name": "Scenario Group A"}]
```

```expect not-contains
c8ctl-scn-group-b
```

### Search groups by name

```sh
c8 search groups --name="Scenario Group B"
```

```expect contains
c8ctl-scn-group-b
```

```expect not-contains
c8ctl-scn-group-a
```

### Search groups sorted ascending with a limit

```sh
c8 search groups --sortBy="Group ID" --asc --limit=50
```

```expect contains
c8ctl-scn-group-a{{*}}c8ctl-scn-group-b
```

### Search with no match says so

```sh
c8 search groups --groupId=c8ctl-scn-no-such-group
```

```expect contains
No groups found
```

### List groups sorted ascending

```sh
c8 list groups --sortBy="Group ID" --asc
```

```expect contains
c8ctl-scn-group-a{{*}}c8ctl-scn-group-b
```

### Search groups sorted descending

```sh
c8 search groups --sortBy="Group ID" --desc --limit=50
```

```expect contains
c8ctl-scn-group-b{{*}}c8ctl-scn-group-a
```

## Delete

### Delete the first group

```sh
c8 delete group c8ctl-scn-group-a
```

```expect contains
✓ Group 'c8ctl-scn-group-a' deleted
```

### Delete the second group

```sh
c8 delete group c8ctl-scn-group-b
```

```expect contains
✓ Group 'c8ctl-scn-group-b' deleted
```

### The deleted group is gone

```sh
c8 get group c8ctl-scn-group-a
```

retry: 60s
exit: 1

```expect contains stderr
Failed to get group
```

### Deleting an unknown group fails

```sh
c8 delete group c8ctl-scn-no-such-group
```

exit: 1

```expect contains stderr
Failed to delete group
```
