# c8ctl Agent Context

This file encodes invariants and conventions for AI agents consuming c8ctl
programmatically. See README.md for general usage.

## Quick Setup

```sh
c8ctl output json   # switch to machine-readable output (session-persistent)
c8ctl help          # get structured JSON command reference
```

## Authentication & Profiles

- Config lives in `~/.config/c8ctl/` (or `$C8CTL_DATA_DIR` override)
- Set active profile: `c8ctl use profile <name>`
- One-off override: append `--profile <name>` to any command
- Modeler profiles: use `modeler:` prefix, e.g. `--profile=modeler:Local Dev`
- Show active profile: `c8ctl which profile`
- Add profile: `c8ctl add profile <name> --baseUrl=<url>`

## Output Mode

- Output mode defaults to the saved session preference; `C8CTL_OUTPUT_MODE` overrides it for one invocation, and `--json` takes precedence over both
- `c8ctl output json` → all subsequent commands emit JSON to stdout
- `c8ctl output text` → human-readable table output
- In JSON mode: operational messages (info/warn/success/error) go to **stderr**;
  data output goes to **stdout**
- The key of a created resource is data: `create pi --json` and `run --json` write
  `{"status":"success","message":…,"key":…}` to **stdout**. `deploy`, `await pi` and
  `create pi --awaitCompletion` print their result as JSON there instead, and their
  success record goes to stderr
- `c8ctl --version` (or `-v`) always writes its result to **stdout**: `c8ctl v<version>` in text mode, or `{"status":"info","message":"c8ctl v<version>"}` in JSON mode. It exits 0, ignores `--fields`, and does not change the saved preference.
- Exit code 1 + JSON error on stderr on failure

## Resource Aliases

| Alias | Full Name            |
|-------|----------------------|
| `pi`  | process-instance(s)  |
| `pd`  | process-definition(s)|
| `ut`  | user-task(s)         |
| `inc` | incident(s)          |
| `msg` | message              |
| `vars`| variable(s)          |
| `var` | variable             |
| `auth`| authorization(s)     |
| `mr`  | mapping-rule(s)      |

## Default Filters

Some `list` commands filter by default. When a default applies, c8ctl prints
one line naming it (on stderr in JSON mode, never on stdout).

| Command     | Default                         | Everything      |
|-------------|---------------------------------|-----------------|
| `list pi`   | state `ACTIVE`                  | `--state=any`   |
| `list ut`   | state `CREATED`                 | `--state=any`   |
| `list inc`  | state `ACTIVE`                  | `--state=any`   |
| `list jobs` | state `CREATED`, `FAILED`, `RETRIES_UPDATED` or `TIMED_OUT` | `--state=any`   |
| `list pd`   | latest version                  | `--allVersions` |

`list pd --version` and `list pd --key` look in every version.

## Agent Flags

These flags exist specifically for agent/programmatic use. They are listed
separately in help output and are distinct from human-use flags.

### `--fields <comma-separated>`

Filters output to only the specified keys. Applies to all `list`, `search`,
and `get` commands at the logger level — works in both text and JSON mode.
Field matching is **case-insensitive**.

```sh
c8ctl list pi --fields Key,State,processDefinitionId
c8ctl list pd --fields Key,processDefinitionId,name | jq .
```

Use this to reduce context window size when parsing output programmatically.

In JSON mode it also filters any success record with a key on stdout, for
example from `create pi`, `run`, batch `migrate pi` or `upgrade plugin`:

```sh
c8ctl create pi --id main --json --fields key   # {"key":"2251799813685249"}
```

If `--fields` names no field of that record (`status`, `message`, `key`), the
whole record is printed, so the key is not lost. If it names some of them but not
`key`, only those are printed. Success records on stderr are not filtered.

### `--dry-run`

Preview the API request without executing it. Supported by most commands.
Emits a JSON object to stdout and exits 0:

`{ "dryRun": true, "command": "...", "method": "...", "url": "...", "body": ... }`

A command that sends several requests (`run`, `get form` without a type flag) prints them in order instead: `{ "dryRun": true, "command": "...", "requests": [{ "method": "...", "url": "...", "body": ... }] }`

```sh
c8ctl create pi --id=my-process --dry-run
c8ctl deploy ./my-process.bpmn --dry-run
c8ctl cancel pi 2251799813685249 --dry-run
```

## JSON Mode Help

In JSON output mode, help commands return structured data instead of text:

```sh
c8ctl output json
c8ctl help          # returns the root help level as JSON
c8ctl help list     # returns the list verb level (its resources) as JSON
```

Help has levels (root → verb → verb + resource → generated operation), in
either word order (`search vars --help`, `help vars search`). Every JSON level has
`level`, `command`, `usage`, `description`, optional `children`, `flags`
(each with a `scope`), `examples`, `notes`, and `next`: the exact
`c8ctl … --help --json` commands for the level below. `--help --json` applies
to one call only. `c8ctl catalog --json` dumps every command (built-ins,
plugins, cluster-api, hub, extensions); `c8ctl complete --json --line '…'`
lists what can come next on a partial command line.

## Direct API Access (`cluster-api`)

`c8ctl cluster-api <resource> <verb>` calls any Orchestration Cluster API operation. The commands are generated from the SDK's spec metadata, so every operation the installed SDK supports has one.

```bash
c8ctl cluster-api --help                                   # every command
c8ctl cluster-api catalog                                  # the catalog as JSON
c8ctl cluster-api process-instance get <processInstanceKey>
c8ctl cluster-api variables search --body '{"filter":{"name":"x"}}' --dry-run
```

Path parameters are positionals, query parameters are flags, `--body` takes the JSON body (or `@file`). JSON responses print as JSON; operations that return XML or text (e.g. `process-definition-xml get`) print it raw, and binary responses (document downloads) are written as bytes to stdout, so redirect them to a file. `--dry-run` shows the request.

## Camunda Hub API (`hub`)

`c8ctl hub <resource> <verb>` calls any Camunda Hub Public API operation. The commands are generated from the `@camunda8/hub-api` SDK's spec metadata by the same engine as `cluster-api`.

```bash
c8ctl hub --help                                           # every command
c8ctl hub catalog                                          # the catalog as JSON
c8ctl hub workspace get <workspaceKey>
c8ctl hub workspaces search --body '{}' --dry-run
```

Configuration comes from the Hub SDK's environment variables: `CAMUNDA_HUB_ADDRESS` plus the API client credentials `CAMUNDA_CLIENT_ID`, `CAMUNDA_CLIENT_SECRET`, `CAMUNDA_OAUTH_URL` and `CAMUNDA_HUB_TOKEN_AUDIENCE`. A 401 means Hub did not accept the credentials; a 403 means the API client lacks access to Hub.

## MCP Proxy

Configure user-scoped client connections before starting an AI harness:

```sh
c8ctl mcp install                         # orchestration, all detected harnesses
c8ctl mcp install --docs                  # docs only, no cluster profile needed
c8ctl mcp install cursor --docs --orchestration
c8ctl mcp uninstall cursor --docs         # leaves orchestration untouched
c8ctl mcp list                            # read-only: managed entries and their profiles
```

Orchestration references the selected saved profile and does not copy credentials. Use `--profile` and `--alias` for another cluster. `--dry-run` previews the selected entries without writing. See `c8ctl help mcp` for supported harnesses.

An MCP (Model Context Protocol) proxy is available:

```sh
c8ctl mcp-proxy                # start STDIO→HTTP MCP proxy (default endpoint)
c8ctl mcp-proxy <mcp-path>     # custom MCP server path
```

Use `c8ctl help mcp-proxy` for full setup and configuration details.

## Pagination & Limits

- Default: fetches up to 1,000,000 results (all pages)
- Use `--limit <n>` to cap results
- `list pi` and `list ut` return only active instances and open tasks by default. Use `--state=any` for every state; `--all` only fetches every page and keeps that default
- Use `--fields` together with `--limit` to minimize payload size

## Error Handling

- In JSON mode, errors emit `{"status":"error","message":"..."}` to stderr
- Classified errors also carry a stable `code` (e.g. `profile-not-found`, `invalid-config`, `no-deployable-files`, `connection-failed`, `deployment-rejected`, `outcome-unknown` (a create was sent but its answer was lost, so it may have been applied; check before retrying), `invalid-spec`, `extension-not-found`), and when known the input `field` and the cluster's RFC 9457 `problem`. Branch on `code`, not on the message text
- Exit code 1 on error, 0 on success (including `--dry-run`)
- Warnings emit `{"status":"warning","message":"..."}` to stderr

## Notes for Plugin Development

This file is for **agent consumption of c8ctl** as a CLI tool.
For **developing c8ctl plugins**, see `PLUGIN-HELP.md` and the plugin
template at `src/templates/AGENTS.md`.
