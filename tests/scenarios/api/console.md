# console: configuration, dry-run and errors

`c8 console <resource> <verb>` calls any Camunda Console API operation,
generated from the `@camunda8/console-api` SDK's operation catalogue. Console
is configured by environment variables only (no profile section):
`CAMUNDA_CONSOLE_CLIENT_ID` and `CAMUNDA_CONSOLE_CLIENT_SECRET`, a Console API
client whose token audience is `api.cloud.camunda.io`, and optionally
`CAMUNDA_CONSOLE_BASE_URL`. This scenario checks the help, `--dry-run`,
`--body` and the errors.

Prerequisites: none for the automated steps (Console is not reached). The
manual step needs a Camunda SaaS organization and a Console API client.

## Phase 1: help

### The verb names the configuration

```sh
c8 console --help
```

```expect contains
Usage: c8ctl console <resource> <verb> [positionals] [flags]
```

```expect contains
CAMUNDA_CONSOLE_CLIENT_ID
```

```expect contains
clusters get
```

```expect contains
--dry-run does not validate the input
```

### One operation shows its request

```sh
c8 console cluster get --help
```

```expect contains
GET /clusters/{clusterUuid}
```

## Phase 2: --dry-run and --body

### The default address is api.cloud.camunda.io

```sh
c8 console cluster get c1 --dry-run
```

```expect json
{"dryRun": true, "command": "console cluster get", "method": "GET", "url": "https://api.cloud.camunda.io/clusters/c1"}
```

### CAMUNDA_CONSOLE_BASE_URL sets the address, --body the request body

```sh
CAMUNDA_CONSOLE_BASE_URL=https://console.example.com c8 console cluster update c1 --body '{"name":"x"}' --dry-run
```

```expect json
{"url": "https://console.example.com/clusters/c1", "body": {"name": "x"}}
```

### --body must be JSON

```sh
c8 console cluster update c1 --body '{' --dry-run
```

exit: 1

```expect contains stderr
--body is not valid JSON
```

### An unknown command is rejected

```sh
c8 console nope get
```

exit: 1

```expect contains stderr
Unknown console command: nope get. Run 'c8ctl console --help' for the list.
```

## Phase 3: credentials

### Missing credentials name the variables

```sh
c8 console clusters get
```

exit: 1

```expect contains stderr
CAMUNDA_CONSOLE_CLIENT_SECRET
```

### Manual: list the clusters of an organization

With `CAMUNDA_CONSOLE_CLIENT_ID` and `CAMUNDA_CONSOLE_CLIENT_SECRET` set to a
Console API client, `c8 console clusters get` prints the organization's
clusters as JSON.

### Manual: save an issued credential with --secret-file

With the Console credentials set, create a disposable API client (or rotate
the secret of one) with a credential-issuing command, e.g.
`c8 console client create <clusterUuid> --body '{"clientName":"disposable","permissions":["Zeebe"]}'`
(give a narrow permission: omitting `permissions` grants all of them).
Run it first without `--secret-file`: it exits 1, sends nothing, and the
error names the missing `--secret-file` flag. Run it again with `--secret-file ./new-secret`:
the file is created with mode 0600 and holds the issued secret, and neither
the text nor the `--json` output prints the secret. Delete the
disposable client afterwards.
