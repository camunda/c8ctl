# c8ctl-plugin-chat

Chat with a Camunda 8 cluster in natural language. The LLM is any
OpenAI-compatible chat-completions endpoint (OpenAI, Ollama, local models,
gateways); it acts on the cluster through the cluster's MCP gateway tools
(`/mcp/cluster`, Camunda 8.9+), using the active profile's address and
credentials.

## Configuration

Environment variables only:

| Variable | Required | Example |
| --- | --- | --- |
| `C8CTL_CHAT_BASE_URL` | yes | `https://api.openai.com/v1`, `http://localhost:11434/v1` |
| `C8CTL_CHAT_MODEL` | yes | `gpt-4o-mini`, `llama3.1` |
| `C8CTL_CHAT_API_KEY` | no (local models) | `sk-…` |

## Usage

```bash
c8ctl chat                                   # interactive session ('exit' to quit)
c8ctl chat --prompt 'How many incidents are open?'   # one-shot
c8ctl chat --profile prod --prompt '…'       # use another profile's cluster
```

Tool calls are reported on stderr; answers go to stdout.
