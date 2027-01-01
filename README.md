# Cocktail (c8ctl) — the official Camunda 8 CLI

**Zero to a running Camunda 8 process in one command: `c8ctl setup`.**

c8ctl (_pronounced: "cocktail"_) is the official command-line interface for Camunda 8, built and maintained by Camunda. Start here when you work with Camunda 8 from a terminal, a script, or an AI coding agent: run a local cluster without Docker, deploy and operate processes on any Camunda 8 cluster, manage identity, and call any Orchestration Cluster API or Camunda Hub API operation. Built on [`@camunda8/orchestration-cluster-api`](https://www.npmjs.com/package/@camunda8/orchestration-cluster-api).

## Features

### Get running fast

- **Guided Setup**: `c8ctl setup` walks you through a complete local environment — local cluster, Desktop Modeler, the Rocket Launch example deployed and running, plus AI assistant tooling. `--yes` takes the defaults, `--remove` tears it all back down
- **Local Cluster**: Run a local Camunda 8 instance directly — no Docker required — with version aliases, `--port`, connector secrets, and physical tenants
- **Desktop Modeler**: `c8ctl modeler install` / `update` / `uninstall` manages the Camunda Desktop Modeler from the terminal

### Develop

- **Deploy & Watch**: Deploy processes, DMN, and forms with table-formatted results; watch mode auto-redeploys on file changes (configurable via `--extensions`)
- **Building Blocks & Projects**: Automatic prioritization of `*_bb-*` folders (🧱) and `camunda.json`-marked projects (📦); `.c8ignore` filters scanning with `.gitignore`-style patterns, and `deployResources` glob patterns in `camunda.json` select a project's deployed files
- **BPMN Lint & Format**: `c8ctl bpmn lint` checks diagrams against recommended and Camunda-version-specific rules; `c8ctl bpmn format` normalizes them
- **FEEL Playground**: `c8ctl feel evaluate` evaluates FEEL expressions locally or against a live cluster
- **Chat**: `c8ctl chat` talks to your cluster in natural language through any OpenAI-compatible LLM (OpenAI, Ollama, local models) and the cluster's MCP gateway tools — see [default-plugins/chat](default-plugins/chat/README.md)
- **Element Templates**: `c8ctl element-template` applies, edits, and inspects Camunda element templates — including out-of-the-box connector templates — directly on BPMN files

### Operate any cluster

- **Search**: Powerful search across process definitions, process instances, user tasks, incidents, jobs, and variables with filter, wildcard, and case-insensitive support
- **Identity Management**: Manage users, roles, groups, tenants, authorizations, and mapping rules
- **Multi-Tenant Support**: Full support for multi-tenancy across all operations
- **Profile Management**: Store and manage multiple cluster configurations; automatically imports read-only profiles from Camunda Modeler
- **Open Applications**: Open Camunda web applications (Operate, Tasklist, Modeler, Optimize) in the browser directly from the CLI
- **Flexible Output**: Switch between human-readable text and JSON output modes

### AI-agent ready

- **MCP, Installed**: `c8ctl mcp install` wires the Camunda orchestration MCP server into your AI harness (Claude, Copilot, and more); add `--docs` to include the docs server
- **Agent Skills**: `c8ctl skills install` adds Camunda AI coding skills to your agent
- **MCP Proxy**: Bridge local MCP clients to remote Camunda 8 for AI agent integration
- **Agent Flags**: `--dry-run` previews API requests and `--fields` filters output columns; machine-readable JSON help and [CONTEXT.md](CONTEXT.md) give agents the full command surface

### Extensible

- **Plugin System**: Extend c8ctl with custom commands via npm packages — cluster, setup, modeler, bpmn, feel, chat, element-template, mcp, and skills are themselves default plugins built on it
- **OpenAPI Extensions**: Point c8ctl at any OpenAPI spec (`c8ctl extension add billing --spec <url|file>`) and get `c8ctl billing <resource> <verb>` commands, with help, completion and `--dry-run` — see [docs/extensions.md](docs/extensions.md)
- **Shell Completion**: Auto-install completions for bash, zsh, and fish with automatic refresh on upgrade
- **Debug Mode**: Enable detailed logging to stderr with `DEBUG=1` or `C8CTL_DEBUG=true`

## Installation

### Requirements

- Node.js 22.20.0+ or 24.5.0+ (for native TypeScript support and post-quantum TLS via OpenSSL 3.5)

### Global Installation (Recommended)

```bash
npm install @camunda8/cli -g
```

After installation, the CLI is available as `c8ctl` (or its alias `c8`).

**Note**: The `c8` alias provides typing ergonomics for common keyboard layouts - the `c` key (left index finger) followed by `8` (right middle finger) makes for a comfortable typing experience on both QWERTY and QWERTZ keyboards.

## Documentation

The full documentation is maintained in this repository under [`docs/`](docs/) and is published — and kept in sync — on [docs.camunda.io](https://docs.camunda.io/docs/next/apis-tools/c8ctl/getting-started/):

- [Getting started](docs/getting-started.md) — install, spin up a local cluster, credentials, profiles, output modes, and shell completion.
- [Cluster inspection and process management](docs/cluster-inspection.md) — list, search, get, and manage process instances, user tasks, incidents, jobs, variables, messages, and forms.
- [Identity management](docs/identity-management.md) — users, roles, groups, tenants, authorizations, and mapping rules.
- [Development workflows](docs/development-workflows.md) — deploy, run, watch, profiles, sessions, and the MCP proxy.
- [Plugins](docs/plugins.md) — scaffold, install, and manage custom commands.
- [Extensions](docs/extensions.md) — turn any OpenAPI spec into a command namespace at runtime.
- [Generated API commands](docs/cluster-api-and-hub.md) — call any Orchestration Cluster API or Camunda Hub API operation with `cluster-api` and `hub`.
- [Command reference](docs/command-reference.md) — every command, flag, resource, and alias.

The `docs/` pages are the single source of truth. When you change CLI behavior, update the relevant page here; a workflow syncs them to camunda-docs.

Release digests and news live on the [c8ctl blog](https://camunda.github.io/c8ctl/blog/).

## Quick start

```bash
# Install
npm install @camunda8/cli -g

# Guided setup: local cluster + Desktop Modeler + example process, deployed and running
c8ctl setup

# ...or take the manual path:

# Start a local Camunda 8 cluster (no Docker required)
c8ctl cluster start

# Deploy a process and start an instance
c8ctl deploy ./my-process.bpmn
c8ctl run my-process

# Inspect running instances
c8ctl list process-instances

# Short overview, then drill down
c8ctl help
c8ctl help <command>
c8ctl help examples deploy   # topics: examples, env, agents, resources, plugins, all
```

More power-ups:

```bash
# Manage local connector secrets (values are never shown or stored by c8ctl)
c8ctl cluster secrets set OPENAI_API_KEY

# Manage isolated local physical tenants (requires a supporting c8run 8.10+ build)
c8ctl cluster physical-tenants add sales

# Lint a BPMN diagram, evaluate a FEEL expression
c8ctl bpmn lint my-process.bpmn
c8ctl feel evaluate 'if amount > 1000 then "manual review" else "auto-approve"' --vars '{"amount": 1200}'

# Plug Camunda into your AI agent
c8ctl skills install
c8ctl mcp install
```

For everything else, see the [documentation](#documentation) above.

## AI agents and scripting

c8ctl ships flags built for AI agents and scripts — `--fields` (filter output columns), `--dry-run` (preview the API request without executing it), and machine-readable JSON help. They are described in `c8ctl help agents`; `c8ctl help all` prints the full reference.

`c8ctl --version` always writes the version result to stdout, including when JSON mode is selected by `--json`, `C8CTL_OUTPUT_MODE`, or the saved preference. See [Output modes](docs/getting-started.md#output-modes) for the text and JSON formats.

See [Development workflows → AI agents and scripting](docs/development-workflows.md#ai-agents-and-scripting) for details and examples. For a full machine-readable reference intended for agents, see [CONTEXT.md](CONTEXT.md).

## Command Structure

```shell
c8ctl <verb> <resource> [arguments] [flags]
```

<!-- verb-resource-list:start -->
<!-- Auto-generated from COMMAND_REGISTRY. Do not edit manually.
     Run: node --experimental-strip-types scripts/sync-readme-commands.ts -->

**Verbs**:

- `list` - List resources (process, identity)
- `search` - Search resources with filters
- `get` - Get resource by key
- `create` - Create resource
- `delete` - Delete resource
- `cancel` - Cancel resource
- `suspend` - Suspend resource
- `resume` - Resume resource
- `migrate` - Migrate process instances to another process definition
- `modify` - Modify process instances: activate, terminate or move elements
- `await` - Create and await completion (alias for create --awaitCompletion)
- `complete` - Complete resource
- `fail` - Fail a job
- `update` - Update a job or cluster variable
- `activate` - Activate jobs by type
- `resolve` - Resolve incident
- `publish` - Publish message
- `correlate` - Correlate message
- `set` - Set variables on an element instance
- `deploy` - Deploy resources
- `run` - Deploy and start process
- `assign` - Assign resource to target
- `unassign` - Unassign resource from target
- `watch` (alias: `w`) - Watch files for changes and auto-deploy
- `open` - Open Camunda web application in browser
- `add` - Add a profile
- `remove` (alias: `rm`) - Remove a profile
- `load` - Load a c8ctl plugin
- `unload` (alias: `rm`) - Unload a c8ctl plugin
- `upgrade` - Upgrade a plugin
- `downgrade` - Downgrade a plugin to a specific version
- `sync` - Synchronize plugins
- `init` - Create a new plugin from the TypeScript or JavaScript template
- `doctor` - Diagnose plugin loading state and collisions
- `auth` - Log in to Camunda in the browser, or log out
- `use` - Set active profile or tenant
- `output` - Show or set output format
- `completion` - Generate shell completion script
- `extension` - Add, list, update or remove runtime OpenAPI extensions
- `cluster-api` - Call any Orchestration Cluster API operation (generated from the SDK)
- `hub` - Call any Camunda Hub Public API operation (generated from the SDK)
- `console` - Call any Camunda Console API operation (generated from the SDK)
- `mcp-proxy` - Start a STDIO to remote HTTP MCP proxy server
- `feedback` - Open the feedback page to report issues or request features
- `catalog` - Show every command as one catalog (for agents)
- `help` (alias: `menu`) - Show help
- `which` - Show active profile or output mode

**Resources**: activity-events, activity-events-csv, authorization (auth), backup, backup-schedule, backups, catalog-asset, catalog-asset-file-usages, catalog-asset-project-usages, catalog-assets, client, clients, cluster, cluster-encryption, cluster-registration, cluster-registrations, cluster-usage-metrics, cluster-variable, clusters, element-instance (ei), environments, external-idp, external-idp-credential, external-idps, failover, file, files, folder, form, from-backup, group, incident (inc), info, ip-allowlist, ip-ranges, ip-whitelist, job, jobs, login, logout, mapping-rule (mr), member, members, message (msg), message-subscription, monitoring, monitoring-client, monitoring-client-password, monitoring-clients, parameters, plugin, process-definition (pd), process-instance (pi), profile, project, project-catalog-asset-usages, project-environments, project-snapshot, project-snapshot-external-resources, project-snapshot-review, project-snapshots, projects, recently-deleted-files, recently-deleted-folders, recently-deleted-projects, recently-deleted-workspaces, resource, restore-status, role, secret, secure-connectivity, secure-connectivity-status, tenant, topology, user, user-task (ut), variable (var, vars), version, versions, wait-state (ws), workspace, workspace-environments, workspaces
<!-- verb-resource-list:end -->

**Tip**: Run `c8ctl help <command>` to see detailed help for specific commands with all available flags.

## Environment Variables

- `CAMUNDA_BASE_URL`: Cluster base URL (e.g. `http://localhost:8080/v2`)
- `CAMUNDA_REST_ADDRESS`: SDK-standard alias for `CAMUNDA_BASE_URL`; `CAMUNDA_BASE_URL` wins when both are set
- `CAMUNDA_AUTH_STRATEGY`: Authentication strategy — `NONE`, `BASIC`, or `OAUTH` (default: derived from the credentials present)
- `CAMUNDA_CLIENT_ID`: OAuth client ID
- `CAMUNDA_CLIENT_SECRET`: OAuth client secret
- `CAMUNDA_TOKEN_AUDIENCE`: OAuth token audience
- `CAMUNDA_OAUTH_URL`: OAuth token endpoint
- `CAMUNDA_OAUTH_SCOPE`: OAuth scope (space-separated)
- `CAMUNDA_USERNAME`: Basic authentication username
- `CAMUNDA_PASSWORD`: Basic authentication password
- `CAMUNDA_DEFAULT_TENANT_ID`: Default tenant ID
- `C8CTL_OUTPUT_MODE`: Per-invocation output mode override (`json` or `text`); does not persist. Lower precedence than `--json`.
- `C8CTL_DATA_DIR`: Override the OS-default data directory for plugins and session state.
- `C8CTL_DEBUG` / `DEBUG`: Enable debug logging to stderr (also sets Camunda SDK logging to `debug`).
- `CAMUNDA_SDK_LOG_LEVEL`: Camunda SDK log level (logs go to stderr). Defaults to `silent`; `--verbose` uses `trace`.

Env vars apply when no `--profile` flag or active session profile is set; a profile always wins. When credential variables are set without a cluster address variable, c8ctl warns that it is falling back to the default `local` profile.

## Configuration Files

### c8ctl Configuration

Configuration is stored in platform-specific user data directories:

- **Linux**: `~/.config/c8ctl/`
- **macOS**: `~/Library/Application Support/c8ctl/`
- **Windows**: `%APPDATA%\c8ctl\`

Files:

- `profiles.json`: Saved cluster configurations
- `session.json`: Active profile, tenant, and output mode
- `auth/`: Logins of `c8ctl auth login`
- `auth-hosts.json`: Hosts you trust with the logins of an issuer
- `plugins.json`: Plugin registry tracking installed plugins
- `extensions/`: Cached specs and commands of runtime OpenAPI extensions

### Camunda Modeler Configuration

c8ctl automatically reads profiles from Camunda Modeler (if installed):

- **Linux**: `~/.config/camunda-modeler/settings.json`
- **macOS**: `~/Library/Application Support/camunda-modeler/settings.json`
- **Windows**: `%APPDATA%\camunda-modeler\settings.json`

Modeler profiles are:

- Read-only in c8ctl (managed via Camunda Modeler)
- Automatically loaded on each command execution
- Prefixed with `modeler:` when used in c8ctl
- Support both cloud and self-managed clusters

<!-- command-reference:start -->

## Command Reference

<!-- Auto-generated pointer. Do not edit manually.
     Run: node --experimental-strip-types scripts/sync-readme-commands.ts -->

A compact list of every verb and resource is in [Command Structure](#command-structure) above.

For the complete reference of every command, flag, resource, and alias, see:

- [`docs/command-reference.md`](docs/command-reference.md) in this repository, or
- the [c8ctl command reference](https://docs.camunda.io/docs/next/apis-tools/c8ctl/command-reference/) on docs.camunda.io.

<!-- command-reference:end -->

## License

MIT - see [LICENSE](LICENSE)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, testing, project structure, and how to add new commands. See [AGENTS.md](AGENTS.md) for commit conventions and coding standards.

### How c8ctl is built

c8ctl is built with [agentic engineering](https://addyosmani.com/blog/agentic-engineering/): Camunda engineers guide the work and decide what ships, and AI coding agents write most of the code. Every change reaches `main` through a pull request that must pass CI: linting, type checks, architectural boundary tests, unit tests on Linux, macOS, and Windows, and integration tests against several Camunda 8 versions.

Repository automation is documented in the
[agentic workflows operator guide](.github/AGENTIC-WORKFLOWS.md). Issue implementation,
dual-engine review, and guarded auto-merge are inactive until explicitly enabled.
