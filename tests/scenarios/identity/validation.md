# Identity commands: argument errors and dry runs

The checks of the identity commands that need no cluster: which `--to-*` and
`--from-*` flags each resource accepts for `assign` and `unassign`, the
errors for a missing ID, a missing or conflicting target and an unknown
resource, and the requests `--dry-run` shows. Every command here fails before
it sends a request, or only previews it.

Prerequisites: none (no cluster is contacted).

## Assign: unsupported targets

Roles take users, groups, tenants and mapping rules; users and mapping rules
take groups and tenants; groups take tenants.

### assign user --to-user is not supported

```sh
c8 assign user c8ctl-scn-x --to-user=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported target flag --to-user for resource 'user'. Use --to-group, --to-tenant.
```

### assign user --to-mapping-rule is not supported

```sh
c8 assign user c8ctl-scn-x --to-mapping-rule=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported target flag --to-mapping-rule for resource 'user'. Use --to-group, --to-tenant.
```

### assign group --to-user is not supported

```sh
c8 assign group c8ctl-scn-x --to-user=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported target flag --to-user for resource 'group'. Use --to-tenant.
```

### assign group --to-group is not supported

```sh
c8 assign group c8ctl-scn-x --to-group=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported target flag --to-group for resource 'group'. Use --to-tenant.
```

### assign group --to-mapping-rule is not supported

```sh
c8 assign group c8ctl-scn-x --to-mapping-rule=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported target flag --to-mapping-rule for resource 'group'. Use --to-tenant.
```

### assign mapping-rule --to-user is not supported

```sh
c8 assign mapping-rule c8ctl-scn-x --to-user=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported target flag --to-user for resource 'mapping-rule'. Use --to-group, --to-tenant.
```

### assign mapping-rule --to-mapping-rule is not supported

```sh
c8 assign mapping-rule c8ctl-scn-x --to-mapping-rule=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported target flag --to-mapping-rule for resource 'mapping-rule'. Use --to-group, --to-tenant.
```

## Assign: missing, conflicting and unknown

### assign without a target names the allowed ones

```sh
c8 assign group c8ctl-scn-x
```

exit: 1

```expect contains stderr
Target required. Use --to-tenant.
```

### assign with two targets is an error

```sh
c8 assign role c8ctl-scn-x --to-user=a --to-group=b
```

exit: 1

```expect contains stderr
Exactly one target flag is required. Conflicting flags: --to-user, --to-group
```

### assign without an ID shows the usage

```sh
c8 assign user
```

exit: 1

```expect contains stderr
Username required. Usage: c8 assign user <username>
```

### assign an unknown resource type

```sh
c8 assign tenant c8ctl-scn-x --to-user=a
```

exit: 1

```expect contains stderr
Cannot assign resource type: tenant. Supported: role, user, group, mapping-rule.
```

## Unassign: unsupported sources

### unassign user --from-user is not supported

```sh
c8 unassign user c8ctl-scn-x --from-user=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported source flag --from-user for resource 'user'. Use --from-group, --from-tenant.
```

### unassign user --from-mapping-rule is not supported

```sh
c8 unassign user c8ctl-scn-x --from-mapping-rule=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported source flag --from-mapping-rule for resource 'user'. Use --from-group, --from-tenant.
```

### unassign group --from-user is not supported

```sh
c8 unassign group c8ctl-scn-x --from-user=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported source flag --from-user for resource 'group'. Use --from-tenant.
```

### unassign group --from-group is not supported

```sh
c8 unassign group c8ctl-scn-x --from-group=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported source flag --from-group for resource 'group'. Use --from-tenant.
```

### unassign group --from-mapping-rule is not supported

```sh
c8 unassign group c8ctl-scn-x --from-mapping-rule=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported source flag --from-mapping-rule for resource 'group'. Use --from-tenant.
```

### unassign mapping-rule --from-user is not supported

```sh
c8 unassign mapping-rule c8ctl-scn-x --from-user=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported source flag --from-user for resource 'mapping-rule'. Use --from-group, --from-tenant.
```

### unassign mapping-rule --from-mapping-rule is not supported

```sh
c8 unassign mapping-rule c8ctl-scn-x --from-mapping-rule=c8ctl-scn-y
```

exit: 1

```expect contains stderr
Unsupported source flag --from-mapping-rule for resource 'mapping-rule'. Use --from-group, --from-tenant.
```

## Unassign: missing and conflicting

### unassign without a source names the allowed ones

```sh
c8 unassign mapping-rule c8ctl-scn-x
```

exit: 1

```expect contains stderr
Source required. Use --from-group, --from-tenant.
```

### unassign with two sources is an error

```sh
c8 unassign role c8ctl-scn-x --from-group=a --from-tenant=b
```

exit: 1

```expect contains stderr
Exactly one source flag is required. Conflicting flags: --from-group, --from-tenant
```

## Dry runs

### assign previews the request

```sh
c8 assign role c8ctl-scn-role --to-user=c8ctl-scn-user --dry-run
```

```expect json
{"dryRun": true, "method": "PUT", "url": "http://test-cluster/v2/roles/c8ctl-scn-role/users/c8ctl-scn-user"}
```

### unassign previews the request

```sh
c8 unassign group c8ctl-scn-group --from-tenant=c8ctl-scn-tenant --dry-run
```

```expect json
{"dryRun": true, "method": "DELETE", "url": "http://test-cluster/v2/tenants/c8ctl-scn-tenant/groups/c8ctl-scn-group"}
```

### create user previews the request

```sh
c8 create user --username=c8ctl-scn-user --name="Scenario User" --password=scn-secret --dry-run
```

```expect json
{"dryRun": true, "method": "POST", "url": "http://test-cluster/v2/users", "body": {"username": "c8ctl-scn-user", "name": "Scenario User"}}
```

### create authorization previews the request

```sh
c8 create auth --ownerId=c8ctl-scn-user --ownerType=USER --resourceType=PROCESS_DEFINITION --resourceId="*" --permissions=READ_PROCESS_DEFINITION --dry-run
```

```expect json
{"dryRun": true, "method": "POST", "url": "http://test-cluster/v2/authorizations", "body": {"ownerId": "c8ctl-scn-user", "ownerType": "USER", "resourceType": "PROCESS_DEFINITION", "resourceId": "*", "permissionTypes": ["READ_PROCESS_DEFINITION"]}}
```

### search auth --own searches the caller's own authorizations

`--own` (Camunda 8.10+) needs no admin permission: it searches the
authorizations of the authenticated user or client.

```sh
c8 search auth --own --resourceType=CLUSTER_VARIABLE --dry-run
```

```expect json
{"dryRun": true, "method": "POST", "url": "http://test-cluster/v2/authentication/me/authorizations/search"}
```

### manual: search auth --own on a cluster without authorizations

Against a Camunda 8.10+ cluster that does not check authorizations, signed in
as a user (for example `demo`):

```sh
c8 search auth --own
```

The command prints `Authorizations are disabled on this cluster: every request
is allowed` and exits with 0.

## Date filters

Users, roles, groups, tenants, authorizations and mapping rules have no date
field, but `list` and `search` accept `--between` and `--dateField` for them
and silently send the request without a filter: a known bug,
https://github.com/camunda/c8ctl/issues/1248. Until it is fixed these steps
are checked by hand.

### manual: list users rejects a date filter (known bug #1248)

```sh
c8 list users --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that users cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: search users rejects a date filter (known bug #1248)

```sh
c8 search users --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that users cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: list roles rejects a date filter (known bug #1248)

```sh
c8 list roles --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that roles cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: search roles rejects a date filter (known bug #1248)

```sh
c8 search roles --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that roles cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: list groups rejects a date filter (known bug #1248)

```sh
c8 list groups --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that groups cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: search groups rejects a date filter (known bug #1248)

```sh
c8 search groups --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that groups cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: list tenants rejects a date filter (known bug #1248)

```sh
c8 list tenants --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that tenants cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: search tenants rejects a date filter (known bug #1248)

```sh
c8 search tenants --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that tenants cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: list authorizations rejects a date filter (known bug #1248)

```sh
c8 list authorizations --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that authorizations cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: search authorizations rejects a date filter (known bug #1248)

```sh
c8 search authorizations --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that authorizations cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: list mapping-rules rejects a date filter (known bug #1248)

```sh
c8 list mapping-rules --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that mapping-rules cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

### manual: search mapping-rules rejects a date filter (known bug #1248)

```sh
c8 search mapping-rules --between=2024-01-01..2024-12-31 --dateField=creationDate
```

The command fails with exit code 1 and says that mapping-rules cannot be filtered by
date (or at least warns that `--between` is ignored). Today it lists every
entry: https://github.com/camunda/c8ctl/issues/1248.

## List filters

`list` accepts the filter flags of `search` for these resources, but sends the
request without them and lists every entry: a known bug,
https://github.com/camunda/c8ctl/issues/1250. Until it is fixed these steps
are checked by hand.

### manual: list users applies its filters (known bug #1250)

```sh
c8 list users --username=c8ctl-scn-user --name="Scenario User" --email=scn@example.com
```

Only the users matching every filter are listed, as with `c8 search users` and
the same flags. Today every entry is listed:
https://github.com/camunda/c8ctl/issues/1250.

### manual: list roles applies its filters (known bug #1250)

```sh
c8 list roles --roleId=c8ctl-scn-role --name="Scenario Role"
```

Only the roles matching every filter are listed, as with `c8 search roles` and
the same flags. Today every entry is listed:
https://github.com/camunda/c8ctl/issues/1250.

### manual: list groups applies its filters (known bug #1250)

```sh
c8 list groups --groupId=c8ctl-scn-group --name="Scenario Group"
```

Only the groups matching every filter are listed, as with `c8 search groups` and
the same flags. Today every entry is listed:
https://github.com/camunda/c8ctl/issues/1250.

### manual: list tenants applies its filters (known bug #1250)

```sh
c8 list tenants --tenantId=c8ctl-scn-tenant --name="Scenario Tenant"
```

Only the tenants matching every filter are listed, as with `c8 search tenants` and
the same flags. Today every entry is listed:
https://github.com/camunda/c8ctl/issues/1250.

### manual: list authorizations applies its filters (known bug #1250)

```sh
c8 list authorizations --ownerId=c8ctl-scn-user --ownerType=USER --resourceType=PROCESS_DEFINITION --resourceId=c8ctl-scn-process
```

Only the authorizations matching every filter are listed, as with `c8 search authorizations` and
the same flags. Today every entry is listed:
https://github.com/camunda/c8ctl/issues/1250.

### manual: list mapping-rules applies its filters (known bug #1250)

```sh
c8 list mapping-rules --mappingRuleId=c8ctl-scn-mr --name="Scenario Rule" --claimName=email --claimValue=scn@example.com
```

Only the mapping-rules matching every filter are listed, as with `c8 search mapping-rules` and
the same flags. Today every entry is listed:
https://github.com/camunda/c8ctl/issues/1250.
