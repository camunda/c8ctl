---
cluster: true
---

# Mapping rules

`c8 create|get|list|search|delete mapping-rule` (alias `mr`) manage the
mapping rules that map token claims to identities. The scenario creates two
rules, reads them back with `get`, `list` and `search` (text and `--json`),
checks the error paths a user hits and deletes them again.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The mapping rules `c8ctl-scn-mr-a` and `c8ctl-scn-mr-b`
must not exist yet; the scenario removes them at the end.

## Create

### Create a mapping rule

```sh
c8 create mapping-rule --mappingRuleId=c8ctl-scn-mr-a --name="Scenario Rule A" --claimName=email --claimValue=scn-a@example.com
```

```expect contains
✓ Mapping rule 'Scenario Rule A' created
```

### Create a second one with the alias, as JSON

```sh
c8 create mr --mappingRuleId=c8ctl-scn-mr-b --name="Scenario Rule B" --claimName=department --claimValue=scn-b --json
```

```expect json stderr
{"status": "success", "message": "Mapping rule 'Scenario Rule B' created"}
```

### Creating the same mapping rule again is rejected

```sh
c8 create mr --mappingRuleId=c8ctl-scn-mr-a --name="Scenario Rule A" --claimName=email --claimValue=scn-a@example.com
```

exit: 1

```expect contains stderr
Failed to create mapping rule
```

### Creating a mapping rule without a claim is an error

```sh
c8 create mr --mappingRuleId=c8ctl-scn-mr-c --name="Scenario Rule C"
```

exit: 1

```expect contains stderr
--claimName is required
```

## Read

### Get a mapping rule by ID

```sh
c8 get mr c8ctl-scn-mr-a --json
```

retry: 60s

```expect json
{"mappingRuleId": "c8ctl-scn-mr-a", "name": "Scenario Rule A", "claimName": "email", "claimValue": "scn-a@example.com"}
```

### Get without an ID is an error

```sh
c8 get mapping-rule
```

exit: 1

```expect contains stderr
Mapping rule ID required. Usage: c8 get mapping-rule <mappingRuleId>
```

### Get an unknown mapping rule fails

```sh
c8 get mr c8ctl-scn-no-such-mr
```

exit: 1

```expect contains stderr
Failed to get mapping rule
```

### List mapping rules shows both

```sh
c8 list mapping-rules --all
```

retry: 60s

```expect contains
c8ctl-scn-mr-a
```

```expect contains
c8ctl-scn-mr-b
```

### List mapping rules with a limit, as JSON

```sh
c8 list mr --limit=1 --json
```

```expect json
[{"Mapping Rule ID": "{{*}}"}]
```

```expect json-length
1
```

### List mapping rules sorted descending

```sh
c8 list mr --sortBy="Mapping Rule ID" --desc
```

```expect contains
c8ctl-scn-mr-b{{*}}c8ctl-scn-mr-a
```

### Search mapping rules by ID

```sh
c8 search mr --mappingRuleId=c8ctl-scn-mr-a --json
```

retry: 60s

```expect json
[{"Mapping Rule ID": "c8ctl-scn-mr-a", "Name": "Scenario Rule A", "Claim Name": "email", "Claim Value": "scn-a@example.com"}]
```

```expect not-contains
c8ctl-scn-mr-b
```

### Search mapping rules by name

```sh
c8 search mapping-rules --name="Scenario Rule B"
```

```expect contains
c8ctl-scn-mr-b
```

```expect not-contains
c8ctl-scn-mr-a
```

### Search mapping rules by claim

```sh
c8 search mr --claimName=department --claimValue=scn-b
```

```expect contains
c8ctl-scn-mr-b
```

```expect not-contains
c8ctl-scn-mr-a
```

### Search mapping rules sorted ascending with a limit

```sh
c8 search mr --sortBy="Mapping Rule ID" --asc --limit=50
```

```expect contains
c8ctl-scn-mr-a{{*}}c8ctl-scn-mr-b
```

### Search with no match says so

```sh
c8 search mr --mappingRuleId=c8ctl-scn-no-such-mr
```

```expect contains
No mapping rules found
```

### List mapping rules sorted ascending

```sh
c8 list mr --sortBy="Mapping Rule ID" --asc
```

```expect contains
c8ctl-scn-mr-a{{*}}c8ctl-scn-mr-b
```

### Search mapping rules sorted descending

```sh
c8 search mr --sortBy="Mapping Rule ID" --desc --limit=50
```

```expect contains
c8ctl-scn-mr-b{{*}}c8ctl-scn-mr-a
```

## Delete

### Delete the first mapping rule

```sh
c8 delete mapping-rule c8ctl-scn-mr-a
```

```expect contains
✓ Mapping rule 'c8ctl-scn-mr-a' deleted
```

### Delete the second one with the alias

```sh
c8 delete mr c8ctl-scn-mr-b
```

```expect contains
✓ Mapping rule 'c8ctl-scn-mr-b' deleted
```

### The deleted mapping rule is gone

```sh
c8 get mr c8ctl-scn-mr-a
```

retry: 60s
exit: 1

```expect contains stderr
Failed to get mapping rule
```

### Deleting an unknown mapping rule fails

```sh
c8 delete mr c8ctl-scn-no-such-mr
```

exit: 1

```expect contains stderr
Failed to delete mapping rule
```
