# mcp-proxy: startup and tool forwarding

`c8 mcp-proxy [mcp-path]` starts a STDIO MCP server that forwards a local MCP
client's requests to the remote MCP server of a Camunda 8 cluster
(`/mcp/cluster` by default, or `/mcp/processes`). It polls the remote tool list
every `--poll-interval` seconds (default 15, `0` disables) and notifies the
client when it changes.

Prerequisites: none for the automated steps (they fail before a client
connects, against `http://test-cluster`). The manual steps need a cluster with
its MCP server enabled and an MCP client such as the MCP Inspector
(`npx @modelcontextprotocol/inspector`).

## Phase 1: help

### The help lists paths, flags and the connection order

```sh
c8 help mcp-proxy
```

```expect contains
Usage: c8ctl mcp-proxy [mcp-path] [flags]
```

```expect contains
--poll-interval
```

```expect contains
/mcp/processes    Process execution tools
```

```expect contains
Connection (highest precedence first):
```

## Phase 2: startup errors

### --poll-interval must be a number

```sh
c8 mcp-proxy --poll-interval abc
```

exit: 1

```expect contains stderr
Invalid --poll-interval 'abc': expected a non-negative number of seconds (0 disables polling)
```

### An unreachable cluster stops the proxy

```sh
c8 mcp-proxy --poll-interval 0
```

exit: 1

```expect contains stderr
Connecting to remote MCP server at: http://test-cluster/mcp/cluster
```

```expect contains stderr
Failed to start MCP proxy
```

```expect exact stdout
```

### The path selects the remote server

```sh
c8 mcp-proxy /mcp/processes
```

exit: 1

```expect contains stderr
Connecting to remote MCP server at: http://test-cluster/mcp/processes
```

### A scheme-less address never prints its credentials or query

```sh
CAMUNDA_BASE_URL= CAMUNDA_AUTH_STRATEGY=NONE CAMUNDA_REST_ADDRESS="//u:pw ScenarioPw1@127.0.0.1:59999/x?tok=@ScenarioTok1" c8 mcp-proxy --verbose --poll-interval 0
```

exit: 1

```expect contains stderr
config.hydrated
```

```expect not-contains stderr
ScenarioPw1
```

```expect not-contains stderr
ScenarioTok1
```

```expect not-contains stdout
ScenarioTok1
```

### The OAuth URL never prints its credentials or query

```sh
CAMUNDA_BASE_URL= CAMUNDA_AUTH_STRATEGY=OAUTH CAMUNDA_CLIENT_ID=cid CAMUNDA_CLIENT_SECRET=csecret CAMUNDA_OAUTH_URL=http://u:ScenarioPw2@127.0.0.1:59997/token?k=ScenarioTok2 CAMUNDA_REST_ADDRESS=http://127.0.0.1:59998 c8 mcp-proxy --verbose --poll-interval 0
```

exit: 1

```expect not-contains stderr
ScenarioPw2
```

```expect not-contains stderr
ScenarioTok2
```

```expect not-contains stdout
ScenarioTok2
```

## Phase 3: against a cluster

### manual: The proxy starts and lists the tools

```sh
c8 mcp-proxy
```

Configure an MCP client (e.g. MCP Inspector, command `c8ctl`, arguments
`mcp-proxy`) against a cluster with its MCP server enabled. The client
connects; stderr shows `Connecting to remote MCP server at:
<cluster>/mcp/cluster`; stdout carries only MCP protocol messages; the
client's tool list matches the cluster's `/mcp/cluster` tools.

### manual: A tool call is forwarded

Call a read-only tool (for example the cluster topology or a process
definition search) from the client. The result is the one the cluster's MCP
server returns, and with a profile using OAuth or basic authentication the call
succeeds (the proxy adds the credentials).

### manual: Tool list changes reach the client

```sh
c8 mcp-proxy --poll-interval 5
```

While the client is connected, change the remote tool list (e.g. restart the
cluster with another MCP configuration). Within about 5 seconds the client
receives a tools-list-changed notification and shows the new list. With
`--poll-interval 0` no such notification arrives.
