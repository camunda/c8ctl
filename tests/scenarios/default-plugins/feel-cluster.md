---
cluster: true
---

# c8 feel on the cluster

`c8 feel evaluate` without `--engine` evaluates the expression with the
cluster's FEEL engine (`POST /v2/expression/evaluation`, Camunda 8.9+).

Prerequisites: a disposable Camunda 8.9+ cluster. The scenario runner does not
gate on the cluster version and CI also runs Camunda 8.8, so these steps are
manual.

The integration matrix runs this file on Camunda 8.8, 8.9 and 8.10
(https://github.com/camunda/c8ctl/issues/1290).

### manual: The cluster evaluates an expression

```sh
c8 feel evaluate "1 + 2"
```

```expect exact
3
```

### manual: Variables reach the cluster engine

```sh
c8 feel evaluate "a + b" --var a=1 --var b=2 --json
```

```expect json
{"result": 3}
```

### manual: An explicit --engine cluster is the same

```sh
c8 feel evaluate "upper case(name)" --engine cluster --vars "{\"name\": \"camunda\"}"
```

```expect contains
CAMUNDA
```
