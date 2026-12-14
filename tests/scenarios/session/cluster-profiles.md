---
cluster: true
profile: cluster
profile: unreachable http://127.0.0.1:1/v2
---

# Profiles against a cluster

A profile carries a cluster's address and credentials. This scenario checks
that commands reach the cluster through the active profile and through
`--profile`, and that a profile pointing at nothing fails with a clear
connection error.

Prerequisites: a disposable cluster (`C8CTL_INTEGRATION=1`,
`CAMUNDA_BASE_URL`). The profile `cluster` points at it with the runner's
credentials; `unreachable` points at a port where nothing listens.

### --profile reaches the cluster

```sh
CAMUNDA_BASE_URL=http://127.0.0.1:1/v2 CAMUNDA_USERNAME=invalid CAMUNDA_PASSWORD=invalid c8 list pi --profile cluster
```

```expect not-contains stderr
Failed
```

### Use the cluster profile

```sh
c8 use profile cluster
```

```expect contains
Now using profile: cluster
```

### Commands reach the cluster through the active profile

```sh
CAMUNDA_BASE_URL=http://127.0.0.1:1/v2 CAMUNDA_USERNAME=invalid CAMUNDA_PASSWORD=invalid c8 list pi
```

```expect not-contains stderr
Failed
```

### An unreachable profile fails with a connection error

```sh
c8 list pi --profile unreachable
```

exit: 1

```expect contains stderr
Failed to list process instance
```

```expect contains stderr
fetch failed
```

```expect contains stderr
http://127.0.0.1:1/v2
```
