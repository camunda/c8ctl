# hub: configuration, dry-run and authentication

`c8 hub <resource> <verb>` calls any Camunda Hub Public API operation,
generated from the `@camunda8/hub-api` SDK. Hub is configured by environment
variables only: `CAMUNDA_HUB_ADDRESS` and an organization API client, either
the block Console emits (`CAMUNDA_CONSOLE_CLIENT_ID`,
`CAMUNDA_CONSOLE_CLIENT_SECRET`, `CAMUNDA_OAUTH_URL`,
`CAMUNDA_CONSOLE_OAUTH_AUDIENCE`) or, as a fallback, `CAMUNDA_CLIENT_ID`,
`CAMUNDA_CLIENT_SECRET`, `CAMUNDA_OAUTH_URL` and `CAMUNDA_HUB_TOKEN_AUDIENCE`. The generated operations are covered by
camunda/api-test-generator; this scenario checks the help, `--dry-run`,
`--body`, the errors and authentication.

Prerequisites: none for the automated steps (no Hub is reached). The manual
steps need a Camunda Hub and an API client for it.

## Phase 1: help

### The verb names the configuration

```sh
c8 hub --help
```

```expect contains
Usage: c8ctl hub <resource> <verb> [positionals] [flags]
```

```expect contains
CAMUNDA_HUB_ADDRESS
```

```expect contains
workspaces search
```

### One operation shows its request

```sh
c8 hub workspaces search --help
```

```expect contains
c8ctl hub workspaces search
```

## Phase 2: --dry-run and --body

### The default address is localhost:8088

```sh
c8 hub workspaces search --body '{}' --dry-run
```

```expect json
{"dryRun": true, "command": "hub workspaces search", "method": "POST", "url": "http://localhost:8088/api/v2/workspaces/search", "body": {}}
```

### CAMUNDA_HUB_ADDRESS sets the address

```sh
CAMUNDA_HUB_ADDRESS=http://hub.example.com c8 hub workspaces search --body '{"page":{"limit":1}}' --dry-run
```

```expect json
{"url": "http://hub.example.com/api/v2/workspaces/search", "body": {"page": {"limit": 1}}}
```

### --body must be JSON

```sh
c8 hub workspaces search --body '{' --dry-run
```

exit: 1

```expect contains stderr
--body is not valid JSON
```

### An unknown command is rejected

```sh
c8 hub nope search
```

exit: 1

```expect contains stderr
Unknown hub command: nope search. Run 'c8ctl hub --help' for the list.
```

### An unreachable Hub names the address variable

```sh
CAMUNDA_HUB_ADDRESS=http://127.0.0.1:9 c8 hub workspaces search --body '{}'
```

exit: 1

```expect contains stderr
Cannot reach Hub: fetch failed. Check CAMUNDA_HUB_ADDRESS.
```

### --reset with nothing refreshed is a no-op

```sh
c8 hub refresh --reset
```

```expect contains
No refreshed hub catalog; the SDK catalog is in use
```

## Phase 3: the Console credential block

### The Console block is the credential set Hub uses

```sh
CAMUNDA_HUB_ADDRESS=https://hub.camunda.io CAMUNDA_CONSOLE_CLIENT_ID=console-id CAMUNDA_CONSOLE_CLIENT_SECRET=console-secret CAMUNDA_OAUTH_URL=https://login.cloud.camunda.io/oauth/token CAMUNDA_CONSOLE_BASE_URL=https://api.cloud.camunda.io CAMUNDA_CONSOLE_OAUTH_AUDIENCE=api.cloud.camunda.io CAMUNDA_CLIENT_ID=cluster-id CAMUNDA_CLIENT_SECRET=cluster-secret c8 hub info get --dry-run --verbose
```

```expect contains stderr
Hub credentials: the Console set (CAMUNDA_CONSOLE_CLIENT_*)
```

```expect contains
https://hub.camunda.io/api/v2/info
```

### Half a Console pair is a configuration error

```sh
CAMUNDA_HUB_ADDRESS=https://hub.camunda.io CAMUNDA_CONSOLE_CLIENT_ID=console-id c8 hub info get --dry-run
```

exit: 1

```expect contains stderr
CAMUNDA_CONSOLE_CLIENT_SECRET is missing
```

### CAMUNDA_CONSOLE_BASE_URL is not the Hub address

```sh
CAMUNDA_CONSOLE_BASE_URL=https://api.cloud.camunda.io c8 hub info get --dry-run
```

exit: 1

```expect contains stderr
SaaS Hub is https://hub.camunda.io
```

### manual: The Console block authenticates against SaaS Hub

```sh
c8 hub workspaces search --body '{}'
```

With `CAMUNDA_HUB_ADDRESS=https://hub.camunda.io` and the block from Console's
Organization management > API page pasted as is, the command exits 0 and
prints the search result. With a cluster client's `CAMUNDA_CLIENT_*` also set,
`hub` still uses the Console client and `c8 get topology` still uses the
cluster client.

## Phase 4: authentication

### manual: Valid credentials return the workspaces

```sh
c8 hub workspaces search --body '{}'
```

With `CAMUNDA_HUB_ADDRESS`, `CAMUNDA_CLIENT_ID`, `CAMUNDA_CLIENT_SECRET`,
`CAMUNDA_OAUTH_URL` and `CAMUNDA_HUB_TOKEN_AUDIENCE` set for an API client of
the Hub, the command exits 0 and prints the search result as JSON with an
`items` array.

### manual: Wrong credentials are rejected

```sh
c8 hub workspaces search --body '{}'
```

With `CAMUNDA_CLIENT_SECRET` set to a wrong value, the command exits 1 and the
message says Hub (or the OAuth server) did not accept the credentials. The
output does not contain the client secret.

### manual: An API client without access is forbidden

```sh
c8 hub workspaces search --body '{}'
```

With credentials of an API client that has no Hub access, the command exits 1
and the message says the API client lacks access (HTTP 403).
