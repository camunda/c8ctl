---
cluster: true
---

# Users

`c8 create|get|list|search|delete user` manage the users of a cluster with
basic authentication. The scenario creates two users, reads them back with
`get`, `list` and `search` (text and `--json`), checks the error paths a user
hits (an unknown user, a duplicate, missing arguments) and deletes them again.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The users `c8ctl-scn-user-a` and `c8ctl-scn-user-b` must
not exist yet; the scenario removes them at the end.

## Create

### Create a user

```sh
c8 create user --username=c8ctl-scn-user-a --name="Scenario User A" --email=scn-a@example.com --password=scn-secret-a
```

```expect contains
✓ User 'c8ctl-scn-user-a' created
```

### Create a second user, with JSON output

In JSON mode the success message is a JSON line on stderr.

```sh
c8 create user --username=c8ctl-scn-user-b --name="Scenario User B" --email=scn-b@example.com --password=scn-secret-b --json
```

```expect json stderr
{"status": "success", "message": "User 'c8ctl-scn-user-b' created"}
```

### Creating the same user again is rejected

```sh
c8 create user --username=c8ctl-scn-user-a --name="Scenario User A" --password=scn-secret-a
```

exit: 1

```expect contains stderr
Failed to create user
```

### Creating a user without a password is an error

```sh
c8 create user --username=c8ctl-scn-user-c
```

exit: 1

```expect contains stderr
--password is required
```

## Read

### Get a user by username

Reads are eventually consistent, so the step is retried until the user is
visible.

```sh
c8 get user c8ctl-scn-user-a --json
```

retry: 60s

```expect json
{"username": "c8ctl-scn-user-a", "name": "Scenario User A", "email": "scn-a@example.com"}
```

### Get without a username is an error

```sh
c8 get user
```

exit: 1

```expect contains stderr
Username required. Usage: c8 get user <username>
```

### Get an unknown user fails

```sh
c8 get user c8ctl-scn-no-such-user
```

exit: 1

```expect contains stderr
Failed to get user
```

### List users shows both

```sh
c8 list users --all
```

retry: 60s

```expect contains
c8ctl-scn-user-a
```

```expect contains
c8ctl-scn-user-b
```

### List users with a limit, as JSON

```sh
c8 list users --limit=1 --json
```

```expect json
[{"Username": "{{*}}"}]
```

```expect json-length
1
```

### List users sorted descending

`--sortBy` sorts the table by one of its columns.

```sh
c8 list users --sortBy=Username --desc
```

```expect contains
c8ctl-scn-user-b{{*}}c8ctl-scn-user-a
```

### Search users by username

```sh
c8 search users --username=c8ctl-scn-user-a --json
```

retry: 60s

```expect json
[{"Username": "c8ctl-scn-user-a", "Name": "Scenario User A", "Email": "scn-a@example.com"}]
```

```expect not-contains
c8ctl-scn-user-b
```

### Search users by name and email

```sh
c8 search users --name="Scenario User B" --email=scn-b@example.com
```

```expect contains
c8ctl-scn-user-b
```

```expect not-contains
c8ctl-scn-user-a
```

### Search users sorted ascending with a limit

```sh
c8 search users --sortBy=Username --asc --limit=10
```

```expect contains
c8ctl-scn-user-a{{*}}c8ctl-scn-user-b
```

### Search with no match says so

```sh
c8 search users --username=c8ctl-scn-no-such-user
```

```expect contains
No users found
```

### List users sorted ascending

```sh
c8 list users --sortBy="Username" --asc
```

```expect contains
c8ctl-scn-user-a{{*}}c8ctl-scn-user-b
```

### Search users sorted descending

```sh
c8 search users --sortBy="Username" --desc --limit=50
```

```expect contains
c8ctl-scn-user-b{{*}}c8ctl-scn-user-a
```

## Delete

### Delete the first user

```sh
c8 delete user c8ctl-scn-user-a
```

```expect contains
✓ User 'c8ctl-scn-user-a' deleted
```

### Delete the second user

```sh
c8 delete user c8ctl-scn-user-b
```

```expect contains
✓ User 'c8ctl-scn-user-b' deleted
```

### The deleted user is gone

```sh
c8 get user c8ctl-scn-user-a
```

retry: 60s
exit: 1

```expect contains stderr
Failed to get user
```

### Deleting an unknown user fails

```sh
c8 delete user c8ctl-scn-no-such-user
```

exit: 1

```expect contains stderr
Failed to delete user
```
