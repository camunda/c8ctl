---
cluster: true
camunda: 8.10
---

# Cluster variable kind and metadata

Camunda 8.10 adds a `kind` to cluster variables (`JSON`, the default, or
`SECRET_REFERENCE`) and string/number `metadata`. The scenario creates a
secret-reference variable with metadata, finds it by kind, updates its
metadata and deletes it.

Prerequisites: a disposable Camunda 8.10+ cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The global variable `C8CTL_SCN_KIND` must not exist yet.

### Create a secret reference with metadata

```sh
c8 create cluster-variable C8CTL_SCN_KIND --kind=SECRET_REFERENCE --value='{"ref":"vault:scn"}' --metadata='{"kind":"CREDENTIAL","rev":1}'
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_KIND' created (global)
```

### Get shows the kind and metadata

```sh
c8 get cluster-variable C8CTL_SCN_KIND --json
```

retry: 60s

```expect json
{"name": "C8CTL_SCN_KIND", "kind": "SECRET_REFERENCE", "metadata": {"kind": "CREDENTIAL", "rev": 1}}
```

### Search by kind

```sh
c8 search cluster-variables --kind=SECRET_REFERENCE --name=C8CTL_SCN_KIND --json
```

retry: 60s

```expect json
[{"Name": "C8CTL_SCN_KIND", "Kind": "SECRET_REFERENCE"}]
```

### Search for the other kind does not find it

```sh
c8 search cluster-variables --kind=JSON --name=C8CTL_SCN_KIND
```

```expect contains
No cluster variables found
```

### Update the metadata

```sh
c8 update cluster-variable C8CTL_SCN_KIND --value='{"ref":"vault:scn"}' --metadata='{"kind":"CREDENTIAL","rev":2}'
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_KIND' updated (global)
```

### Get shows the new metadata

```sh
c8 get cluster-variable C8CTL_SCN_KIND --json
```

retry: 60s

```expect json
{"kind": "SECRET_REFERENCE", "metadata": {"rev": 2}}
```

### Delete the variable

```sh
c8 delete cluster-variable C8CTL_SCN_KIND
```

```expect contains
✓ Cluster variable 'C8CTL_SCN_KIND' deleted (global)
```
