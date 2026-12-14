---
profile: dev http://localhost:8080/v2
---

# c8 mcp

`c8 mcp install|uninstall|list` writes, removes and lists the c8ctl-managed
Camunda MCP servers in the user config of AI harnesses (Claude Code, GitHub
Copilot, Cursor, VS Code, Claude Desktop). The orchestration server runs
`c8ctl mcp-proxy` with a saved profile; the docs server (`--docs`) is the
hosted Camunda docs MCP.

Prerequisites: none. The scenario's `HOME` is a temporary directory, so the
harness configs it writes are thrown away. It saves a profile `dev`.

## Phase 1: preview

### Nothing is installed yet

```sh
c8 mcp list
```

```expect contains
No c8ctl-managed MCP entries found.
```

### Nothing is installed yet, in JSON

```sh
c8 mcp list --json
```

```expect exact
[]
```

### Dry run of the orchestration server

```sh
c8 mcp install claude-code --profile dev --dry-run --json
```

```expect json
{"dryRun": true, "command": "mcp install", "changes": [{"harness": "claude-code", "server": "camunda", "status": "installed", "config": {"args": ["mcp-proxy", "--profile", "dev"]}}]}
```

### Dry run of both servers

```sh
c8 mcp install claude-code --docs --orchestration --profile dev --dry-run --json
```

```expect json
{"changes": [{"server": "camunda"}, {"server": "camunda-docs", "config": {"type": "http"}}]}
```

### The docs server needs no profile

```sh
c8 mcp install claude-code --docs --dry-run --json
```

```expect json
{"changes": [{"server": "camunda-docs"}]}
```

```expect not-contains
mcp-proxy
```

## Phase 2: install, list, uninstall

### Install with an alias

```sh
c8 mcp install claude-code --profile dev --alias my-camunda
```

```expect contains
my-camunda | installed
```

```expect contains
Restart or reload the selected harnesses to activate MCP.
```

### List shows the entry

```sh
c8 mcp list claude-code --json
```

```expect json
[{"harness": "claude-code", "server": "my-camunda", "target": "orchestration", "profile": "dev"}]
```

### Uninstall it

```sh
c8 mcp uninstall claude-code --alias my-camunda --preserve-conflicts
```

```expect contains
my-camunda | removed
```

### The list is empty again

```sh
c8 mcp list
```

```expect contains
No c8ctl-managed MCP entries found.
```

## Phase 3: error handling

### The orchestration server needs a saved profile

```sh
c8 mcp install claude-code
```

exit: 1

```expect contains stderr
MCP installation requires a saved profile.
```

### An unknown harness

```sh
c8 mcp install bogus-harness --profile dev --dry-run
```

exit: 1

```expect contains stderr
Unsupported MCP harness 'bogus-harness'
```

### An unknown subcommand

```sh
c8 mcp bogus
```

exit: 1

```expect contains stderr
Unknown command: mcp bogus
```

## Phase 4: in a harness

### manual: Claude Code connects to the cluster

```sh
c8 mcp install claude-code --profile <a profile of a running cluster>
```

Restart Claude Code. `/mcp` lists the `camunda` server as connected, and asking
it for the cluster topology returns the cluster's brokers.

### manual: The docs server signs in

```sh
c8 mcp install claude-code --docs
```

On first use the docs server opens a browser to sign in; afterwards Claude Code
answers a Camunda docs question through `camunda-docs`.
