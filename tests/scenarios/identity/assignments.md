---
cluster: true
---

# Assign and unassign identity members

`c8 assign <resource> <id> --to-<target>=<id>` adds a member to a role, group
or tenant; `c8 unassign <resource> <id> --from-<source>=<id>` removes it. The
scenario creates one user, group, tenant, role and mapping rule, makes every
supported assignment, undoes each one and removes the resources again. Which
targets each resource supports, and the errors for the others, are checked
without a cluster in `identity/validation.md`.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). None of the `c8ctl-scn-asg-*` resources may exist yet.

## Set up the members

### Create the user

```sh
c8 create user --username=c8ctl-scn-asg-user --name="Assignment User" --password=scn-secret
```

```expect contains
✓ User 'c8ctl-scn-asg-user' created
```

### Create the group

```sh
c8 create group --groupId=c8ctl-scn-asg-group --name="Assignment Group"
```

```expect contains
✓ Group 'Assignment Group' created
```

### Create the tenant

```sh
c8 create tenant --tenantId=c8ctl-scn-asg-tenant --name="Assignment Tenant"
```

```expect contains
✓ Tenant 'c8ctl-scn-asg-tenant' created
```

### Create the role

```sh
c8 create role --roleId=c8ctl-scn-asg-role --name="Assignment Role"
```

```expect contains
✓ Role 'Assignment Role' created
```

### Create the mapping rule

```sh
c8 create mr --mappingRuleId=c8ctl-scn-asg-mr --name="Assignment Rule" --claimName=department --claimValue=scn-asg
```

```expect contains
✓ Mapping rule 'Assignment Rule' created
```

## Assign

### Assign the role to the user

```sh
c8 assign role c8ctl-scn-asg-role --to-user=c8ctl-scn-asg-user
```

retry: 30s

```expect contains
✓ Role 'c8ctl-scn-asg-role' assigned to user 'c8ctl-scn-asg-user'
```

### Assign the role to the group

```sh
c8 assign role c8ctl-scn-asg-role --to-group=c8ctl-scn-asg-group
```

retry: 30s

```expect contains
✓ Role 'c8ctl-scn-asg-role' assigned to group 'c8ctl-scn-asg-group'
```

### Assign the role to the tenant

```sh
c8 assign role c8ctl-scn-asg-role --to-tenant=c8ctl-scn-asg-tenant
```

retry: 30s

```expect contains
✓ Role 'c8ctl-scn-asg-role' assigned to tenant 'c8ctl-scn-asg-tenant'
```

### Assign the role to the mapping rule

```sh
c8 assign role c8ctl-scn-asg-role --to-mapping-rule=c8ctl-scn-asg-mr
```

retry: 30s

```expect contains
✓ Role 'c8ctl-scn-asg-role' assigned to mapping rule 'c8ctl-scn-asg-mr'
```

### Assign the user to the group

```sh
c8 assign user c8ctl-scn-asg-user --to-group=c8ctl-scn-asg-group
```

retry: 30s

```expect contains
✓ User 'c8ctl-scn-asg-user' assigned to group 'c8ctl-scn-asg-group'
```

### Assign the user to the tenant

```sh
c8 assign user c8ctl-scn-asg-user --to-tenant=c8ctl-scn-asg-tenant
```

retry: 30s

```expect contains
✓ User 'c8ctl-scn-asg-user' assigned to tenant 'c8ctl-scn-asg-tenant'
```

### Assign the group to the tenant

```sh
c8 assign group c8ctl-scn-asg-group --to-tenant=c8ctl-scn-asg-tenant
```

retry: 30s

```expect contains
✓ Group 'c8ctl-scn-asg-group' assigned to tenant 'c8ctl-scn-asg-tenant'
```

### Assign the mapping rule to the group

```sh
c8 assign mapping-rule c8ctl-scn-asg-mr --to-group=c8ctl-scn-asg-group
```

retry: 30s

```expect contains
✓ Mapping rule 'c8ctl-scn-asg-mr' assigned to group 'c8ctl-scn-asg-group'
```

### Assign the mapping rule to the tenant

```sh
c8 assign mapping-rule c8ctl-scn-asg-mr --to-tenant=c8ctl-scn-asg-tenant
```

retry: 30s

```expect contains
✓ Mapping rule 'c8ctl-scn-asg-mr' assigned to tenant 'c8ctl-scn-asg-tenant'
```

### Assignment output as JSON

The role is already assigned to the user, so the assignment is repeated in
JSON mode only after it was undone. Here: unassign, then assign again with
`--json`.

```sh
c8 unassign role c8ctl-scn-asg-role --from-user=c8ctl-scn-asg-user
```

```expect contains
✓ Role 'c8ctl-scn-asg-role' unassigned from user 'c8ctl-scn-asg-user'
```

### Assign the role to the user again, as JSON

```sh
c8 assign role c8ctl-scn-asg-role --to-user=c8ctl-scn-asg-user --json
```

```expect json stderr
{"status": "success", "message": "Role 'c8ctl-scn-asg-role' assigned to user 'c8ctl-scn-asg-user'"}
```

### Assigning to an unknown role fails

```sh
c8 assign role c8ctl-scn-no-such-role --to-user=c8ctl-scn-asg-user
```

exit: 1

```expect contains stderr
Failed to assign role
```

## Unassign

### Unassign the role from the user

```sh
c8 unassign role c8ctl-scn-asg-role --from-user=c8ctl-scn-asg-user
```

```expect contains
✓ Role 'c8ctl-scn-asg-role' unassigned from user 'c8ctl-scn-asg-user'
```

### Unassign the role from the group

```sh
c8 unassign role c8ctl-scn-asg-role --from-group=c8ctl-scn-asg-group
```

```expect contains
✓ Role 'c8ctl-scn-asg-role' unassigned from group 'c8ctl-scn-asg-group'
```

### Unassign the role from the tenant

```sh
c8 unassign role c8ctl-scn-asg-role --from-tenant=c8ctl-scn-asg-tenant
```

```expect contains
✓ Role 'c8ctl-scn-asg-role' unassigned from tenant 'c8ctl-scn-asg-tenant'
```

### Unassign the role from the mapping rule

```sh
c8 unassign role c8ctl-scn-asg-role --from-mapping-rule=c8ctl-scn-asg-mr
```

```expect contains
✓ Role 'c8ctl-scn-asg-role' unassigned from mapping rule 'c8ctl-scn-asg-mr'
```

### Unassign the user from the group

```sh
c8 unassign user c8ctl-scn-asg-user --from-group=c8ctl-scn-asg-group
```

```expect contains
✓ User 'c8ctl-scn-asg-user' unassigned from group 'c8ctl-scn-asg-group'
```

### Unassign the user from the tenant

```sh
c8 unassign user c8ctl-scn-asg-user --from-tenant=c8ctl-scn-asg-tenant
```

```expect contains
✓ User 'c8ctl-scn-asg-user' unassigned from tenant 'c8ctl-scn-asg-tenant'
```

### Unassign the group from the tenant

```sh
c8 unassign group c8ctl-scn-asg-group --from-tenant=c8ctl-scn-asg-tenant
```

```expect contains
✓ Group 'c8ctl-scn-asg-group' unassigned from tenant 'c8ctl-scn-asg-tenant'
```

### Unassign the mapping rule from the group

```sh
c8 unassign mapping-rule c8ctl-scn-asg-mr --from-group=c8ctl-scn-asg-group
```

```expect contains
✓ Mapping rule 'c8ctl-scn-asg-mr' unassigned from group 'c8ctl-scn-asg-group'
```

### Unassign the mapping rule from the tenant

```sh
c8 unassign mapping-rule c8ctl-scn-asg-mr --from-tenant=c8ctl-scn-asg-tenant
```

```expect contains
✓ Mapping rule 'c8ctl-scn-asg-mr' unassigned from tenant 'c8ctl-scn-asg-tenant'
```

### Unassigning a member that is not assigned fails

```sh
c8 unassign user c8ctl-scn-asg-user --from-group=c8ctl-scn-asg-group
```

exit: 1

```expect contains stderr
Failed to unassign user
```

## Clean up

### Delete the mapping rule

```sh
c8 delete mr c8ctl-scn-asg-mr
```

### Delete the role

```sh
c8 delete role c8ctl-scn-asg-role
```

### Delete the tenant

```sh
c8 delete tenant c8ctl-scn-asg-tenant
```

### Delete the group

```sh
c8 delete group c8ctl-scn-asg-group
```

### Delete the user

```sh
c8 delete user c8ctl-scn-asg-user
```
