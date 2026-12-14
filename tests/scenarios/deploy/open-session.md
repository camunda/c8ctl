---
profile: staging http://staging.example.com:8080/v2
profile: prod https://prod.example.com/v2
use-profile: staging
output: json
---

# c8 open with a session profile and JSON output

Extends the pilot `../open/open.md`: the active profile from the session
(`c8 use profile`) picks the cluster, `--profile` overrides it for one command,
and the session's JSON output mode applies.

Prerequisites: none (no cluster is contacted). The scenario sets two profiles,
`staging` and `prod`, makes `staging` active and the output mode JSON.

### The active profile picks the URL and wins over CAMUNDA_BASE_URL

The runner sets `CAMUNDA_BASE_URL`; the active profile overrides it, and the
command says so.

```sh
c8 open operate --dry-run
```

```expect json stderr
{"message": "Opening operate at: http://staging.example.com:8080/operate"}
```

```expect contains stderr
Active profile 'staging' is overriding CAMUNDA_* environment variables.
```

### --profile overrides the active profile

```sh
c8 open tasklist --dry-run --profile prod
```

```expect json stderr
{"status": "info", "message": "Opening tasklist at: https://prod.example.com/tasklist"}
```

```expect not-contains stderr
staging
```

### Unknown application in JSON mode

```sh
c8 open console
```

exit: 1

```expect contains stderr
operate, tasklist, modeler, optimize
```
