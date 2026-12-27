---
fixtures: api-body.json
---

# c8 feel

`c8 feel evaluate '<expression>'` evaluates a FEEL expression. The default
engine is the cluster's (`POST /v2/expression/evaluation`, Camunda 8.9+);
`--engine local` evaluates offline with feelin. Variables come from `--vars`
or its alias `--variables` (a JSON object, `@file.json` or `@-`) and
`--var name=value` (repeatable, dot paths nest).

Prerequisites: none. This scenario never contacts a cluster: the cluster
engine is checked with `--dry-run`. The cluster round trip is in
`feel-cluster.md`.

## Phase 1: local engine

### A simple expression

```sh
c8 feel evaluate "1 + 2" --engine local
```

```expect exact
3
```

### A leading = is optional

```sh
c8 feel evaluate "=1 + 2" --engine local
```

```expect exact
3
```

### Individual variables with --var

```sh
c8 feel evaluate "a + b" --var a=1 --var b=2 --engine local
```

```expect exact
3
```

### Dot paths nest

```sh
c8 feel evaluate "person.name" --var person.name=Alice --engine local --json
```

```expect json
{"expression": "person.name", "result": "Alice"}
```

### JSON values in --var

```sh
c8 feel evaluate "sum(items)" --var "items=[1,2,3]" --engine local
```

```expect exact
6
```

### Bulk variables with --vars

```sh
c8 feel evaluate "x" --vars "{\"x\": \"hi\"}" --engine local --json
```

```expect json
{"expression": "x", "result": "hi", "warnings": []}
```

### --variables is an alias for --vars

```sh
c8 feel evaluate "a + b" --variables "{\"a\": 1, \"b\": 2}" --engine local
```

```expect exact
3
```

### Bulk variables from a file

```sh
c8 feel evaluate "page.limit" --variables @api-body.json --engine local
```

```expect exact
5
```

## Phase 2: cluster engine (dry run)

### The request the cluster engine sends

```sh
c8 feel evaluate "1 + 2" --dry-run
```

```expect contains
POST http://test-cluster/v2/expression/evaluation
```

```expect contains
"expression": "= 1 + 2"
```

### --tenant sets the tenant of the request

```sh
c8 feel evaluate "1 + 2" --tenant t1 --dry-run --json
```

```expect json
{"dryRun": true, "command": "feel evaluate", "payload": {"expression": "= 1 + 2", "tenantId": "t1"}}
```

## Phase 3: error handling

### No expression

```sh
c8 feel evaluate
```

exit: 1

```expect contains stderr
Missing expression. Usage: c8ctl feel evaluate '<expression>'
```

### An invalid expression

```sh
c8 feel evaluate "1 +" --engine local
```

exit: 1

```expect contains stderr
Failed to parse expression
```

### An unknown engine

```sh
c8 feel evaluate "1" --engine bogus
```

exit: 1

```expect contains stderr
Invalid --engine value 'bogus'. Expected 'cluster' or 'local'.
```

### --vars that is not JSON

```sh
c8 feel evaluate "a" --vars notjson --engine local
```

exit: 1

```expect contains stderr
Invalid JSON for --vars
```

### --vars together with --variables

```sh
c8 feel evaluate "a + b" --vars "{\"a\": 1}" --variables "{\"b\": 2}" --engine local
```

exit: 1

```expect contains stderr
Use either --variables or --vars, not both
```

### An unknown subcommand

```sh
c8 feel bogus
```

exit: 1

```expect contains stderr
Unknown subcommand 'bogus'. Available: evaluate
```

```expect exact
```
