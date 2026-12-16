# c8 chat

`c8 chat` chats with the cluster in natural language through an
OpenAI-compatible chat-completions endpoint (`C8CTL_CHAT_BASE_URL`,
`C8CTL_CHAT_MODEL`, `C8CTL_CHAT_API_KEY`). The model uses the cluster's MCP
gateway tools (Camunda 8.9+). `--prompt` asks one question and exits.

Prerequisites: none for the automated steps, which check the configuration
errors. The manual steps need a language model endpoint and a cluster.

## Phase 1: error handling

### The model endpoint is required

```sh
c8 chat --prompt "How many incidents are open?"
```

exit: 1

```expect contains stderr
C8CTL_CHAT_BASE_URL is not set.
```

### An unreachable MCP gateway

```sh
C8CTL_CHAT_BASE_URL=http://127.0.0.1:9/v1 C8CTL_CHAT_MODEL=test CAMUNDA_BASE_URL=http://127.0.0.1:9/v2 c8 chat --prompt "hi"
```

exit: 1

```expect contains stderr
Cannot connect to the cluster's MCP gateway at http://127.0.0.1:9/mcp/cluster
```

### The query of a non-canonical cluster URL is redacted

```sh
C8CTL_CHAT_BASE_URL=http://127.0.0.1:9/v1 C8CTL_CHAT_MODEL=test CAMUNDA_REST_ADDRESS='HTTP://127.0.0.1:9/a/../custom?tok=leaky-tok-1' c8 chat --prompt "hi"
```

exit: 1

```expect contains stderr
Cannot connect to the cluster's MCP gateway at
```

```expect not-contains stderr
leaky-tok-1
```

### The query of a non-canonical cluster URL is redacted in JSON output too

```sh
C8CTL_CHAT_BASE_URL=http://127.0.0.1:9/v1 C8CTL_CHAT_MODEL=test C8CTL_OUTPUT_MODE=json CAMUNDA_REST_ADDRESS='HTTP://127.0.0.1:9/a/../custom?tok=leaky-tok-1' c8 chat --prompt "hi"
```

exit: 1

```expect not-contains stdout
leaky-tok-1
```

```expect not-contains stderr
leaky-tok-1
```

### An invalid tool cache lifetime is refused

```sh
C8CTL_CHAT_BASE_URL=http://127.0.0.1:9/v1 C8CTL_CHAT_MODEL=test C8CTL_CHAT_TOOLS_TTL_SECONDS=soon c8 chat --prompt "hi"
```

exit: 1

```expect contains stderr
C8CTL_CHAT_TOOLS_TTL_SECONDS must be a non-negative number of seconds, got 'soon'.
```

### Credentials in the model endpoint are refused

```sh
C8CTL_CHAT_BASE_URL=http://user:hunter2-pw@127.0.0.1:9/v1 C8CTL_CHAT_MODEL=test c8 chat --prompt "hi"
```

exit: 1

```expect contains stderr
must not contain a user name or password
```

```expect not-contains stderr
hunter2-pw
```

### Credentials are refused in JSON output too

```sh
C8CTL_CHAT_BASE_URL=http://user:hunter2-pw@127.0.0.1:9/v1 C8CTL_CHAT_MODEL=test C8CTL_OUTPUT_MODE=json c8 chat --prompt "hi"
```

exit: 1

```expect not-contains stdout
hunter2-pw
```

```expect not-contains stderr
hunter2-pw
```

## Phase 2: with a model

### manual: One question

```sh
C8CTL_CHAT_BASE_URL=http://localhost:11434/v1 C8CTL_CHAT_MODEL=<model> c8 chat --prompt "How many incidents are open?"
```

With a running Camunda 8.9+ cluster and a model that supports tools, the
answer uses the cluster's data, and the command exits 0.

### manual: Interactive session

```sh
c8 chat
```

A prompt opens; questions are answered in turn until you exit the session.
