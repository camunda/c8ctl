# c8ctl-plugin-setup

Default c8ctl plugin providing the guided first-run setup for local Camunda 8
development.

## Commands

- `c8ctl setup` — the guided wizard: install and start a local cluster,
  install Desktop Modeler, deploy the AI Agent Chat With Tools example, and
  set up AI assistant tooling (skills, MCP servers). LLM Access is part of
  the defaults: it configures Camunda-provided LLM access to run AI Agents
  and signs in with GitHub during its step. Nothing is installed without a
  selection or `--yes`.
- `c8ctl setup --yes` — set up the defaults without prompting, including the
  AI Agent example. Setup installs Camunda 8 Run, runs `c8ctl llm configure`, then
  starts the cluster, deploys the example and starts an instance with a sample
  `inputText` request. The next steps link to the running instance in Operate,
  show how to inspect and run it again with a different request, and explain
  how to start another instance in Tasklist by submitting the `inputText` field
  in the "How can I help you today?" form.
- `c8ctl setup --blueprint rocket-launch --yes` — use Rocket Launch instead;
  setup deploys it and starts a process instance automatically.
- `c8ctl setup --remove` — preview and remove setup-managed MCP entries,
  Camunda skills, a c8ctl-managed Desktop Modeler installation, blueprint
  files, and the local cluster: the cluster is stopped, and its runtime
  data and downloaded Camunda 8 Run binaries are deleted.

Before running setup with LLM Access, start the Camunda-provided LLM key
service (default `http://localhost:4444`; set `C8CTL_LLM_KEY_SERVICE_URL` to
use another origin). Setup checks reachability before opening sign-in and
reports recovery steps if the service is unavailable.

## Architecture

The wizard orchestrates the commands that own each capability instead of
reimplementing them: `c8ctl cluster start`/`stop` (cluster plugin),
`c8ctl modeler install` (modeler plugin), `c8ctl skills install` (skills
plugin), `c8ctl mcp install` (mcp plugin) and `c8ctl deploy` (core). After
deployment, setup starts the process through the cluster client.
Setup runs `c8ctl cluster install stable`, then `c8ctl llm configure` for LLM
Access, and starts the cluster only after LLM setup succeeds; deselecting LLM
Access skips the LLM step and lets the cluster start directly. Children run
pinned to text output; their progress is buffered and surfaces only when a
step fails.

Removal orchestrates the same owners: the unified preview is built from
shared inspection helpers and a `modeler uninstall --dry-run` probe, and after
one confirmation the actual teardown runs as child commands —
`c8ctl cluster stop --purge` followed by `c8ctl cluster purge`/`delete` per
installed version, `c8ctl mcp uninstall` per harness,
`c8ctl skills uninstall --harness <harness> --yes`, and `c8ctl modeler uninstall`.

## Flags

`--blueprint <ai-agent-chat-with-tools|rocket-launch>`, `--modeler`,
`--no-modeler`, `--docs-mcp`, `--remove`, plus
the global `--yes`, `--json`, `--dry-run`, `--quiet`, and `--verbose` flags.

**Exit codes:** `0` when every selected step succeeded or nothing was
installed for lack of a go-ahead; `1` when arguments failed validation or any
step or removal action failed (remaining eligible steps still ran).
