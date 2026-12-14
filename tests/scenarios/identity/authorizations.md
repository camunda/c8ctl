---
cluster: true
---

# Authorizations

`c8 create|get|list|search|delete authorization` (alias `auth`) manage the
permissions an owner (user, group, role, client or mapping rule) has on a
resource. The scenario creates an authorization, finds its key with `search`,
reads it with `get` and `list` (text and `--json`), checks the error paths a
user hits (missing and invalid options, an unknown key) and deletes it again.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). No authorization may exist yet for the owner
`c8ctl-scn-auth-owner`, and no user with that name; the scenario creates the
user as the owner (8.8 rejects an authorization for an unknown owner) and
removes both at the end.

## Create

### Create the owner

```sh
c8 create user --username=c8ctl-scn-auth-owner --name="Scenario Auth Owner" --password=scn-secret-auth
```

```expect contains
✓ User 'c8ctl-scn-auth-owner' created
```

### Create an authorization

```sh
c8 create authorization --ownerId=c8ctl-scn-auth-owner --ownerType=USER --resourceType=PROCESS_DEFINITION --resourceId=c8ctl-scn-process --permissions=READ_PROCESS_DEFINITION,READ_PROCESS_INSTANCE
```

```expect contains
✓ Authorization created
```

### Creating an authorization without an owner type is an error

```sh
c8 create auth --ownerId=c8ctl-scn-auth-owner --resourceType=PROCESS_DEFINITION --resourceId=c8ctl-scn-process --permissions=READ_PROCESS_DEFINITION
```

exit: 1

```expect contains stderr
--ownerType is required
```

### An invalid resource type lists the valid ones

Resource types are upper case, as the API defines them.

```sh
c8 create auth --ownerId=c8ctl-scn-auth-owner --ownerType=USER --resourceType=process-definition --resourceId=c8ctl-scn-process --permissions=READ
```

exit: 1

```expect contains stderr
Invalid --resourceType "process-definition". Valid values: {{*}}PROCESS_DEFINITION
```

### An invalid permission is named

```sh
c8 create auth --ownerId=c8ctl-scn-auth-owner --ownerType=USER --resourceType=PROCESS_DEFINITION --resourceId=c8ctl-scn-process --permissions=READ_PROCESS_DEFINITION,FLY
```

exit: 1

```expect contains stderr
Invalid --permissions: FLY. Valid values:
```

## Read

### Search by owner finds it and gives its key

```sh
c8 search auth --ownerId=c8ctl-scn-auth-owner --ownerType=USER --resourceType=PROCESS_DEFINITION --resourceId=c8ctl-scn-process --json
```

retry: 60s
capture: authKey = json:0.Key

```expect json
[{"Owner ID": "c8ctl-scn-auth-owner", "Owner Type": "USER", "Resource Type": "PROCESS_DEFINITION", "Resource ID": "c8ctl-scn-process", "Permissions": "{{*}}READ_PROCESS_INSTANCE{{*}}"}]
```

### Search by resource, sorted, with a limit

```sh
c8 search authorizations --resourceType=PROCESS_DEFINITION --resourceId=c8ctl-scn-process --sortBy="Owner ID" --asc --limit=10
```

```expect contains
c8ctl-scn-auth-owner
```

### Get the authorization by its key

```sh
c8 get auth {{authKey}} --json
```

retry: 60s

```expect json
{"authorizationKey": "{{authKey}}", "ownerId": "c8ctl-scn-auth-owner", "ownerType": "USER", "resourceType": "PROCESS_DEFINITION", "resourceId": "c8ctl-scn-process"}
```

### Get without a key is an error

```sh
c8 get authorization
```

exit: 1

```expect contains stderr
Authorization key required. Usage: c8 get authorization <authorizationKey>
```

### Get an unknown key fails

```sh
c8 get auth 1
```

exit: 1

```expect contains stderr
Failed to get authorization
```

### List authorizations shows it

```sh
c8 list authorizations --all
```

```expect contains
c8ctl-scn-auth-owner
```

### List authorizations sorted, with a limit, as JSON

```sh
c8 list auth --sortBy=Key --desc --limit=1 --json
```

```expect json
[{"Key": "{{*}}"}]
```

```expect json-length
1
```

### Search with no match says so

```sh
c8 search auth --ownerId=c8ctl-scn-no-such-owner
```

```expect contains
No authorizations found
```

### List and search authorizations in both sort orders

```sh
c8 list auth --sortBy="Owner ID" --asc
```

```expect contains
c8ctl-scn-auth-owner
```

### Search authorizations sorted descending

```sh
c8 search auth --ownerId=c8ctl-scn-auth-owner --sortBy=Key --desc
```

```expect contains
c8ctl-scn-auth-owner
```

## Delete

### Delete the authorization

```sh
c8 delete auth {{authKey}}
```

```expect contains
✓ Authorization '{{authKey}}' deleted
```

### The deleted authorization is gone

```sh
c8 get auth {{authKey}}
```

retry: 60s
exit: 1

```expect contains stderr
Failed to get authorization
```

### Deleting an unknown key fails

```sh
c8 delete auth 1
```

exit: 1

```expect contains stderr
Failed to delete authorization
```

### Delete the owner

```sh
c8 delete user c8ctl-scn-auth-owner
```

```expect contains
✓ User 'c8ctl-scn-auth-owner' deleted
```
