---
title: "What's new in c8ctl since 8.10"
date: 2026-12-14
summary: "Guided setup, process operations, agent skills and MCP, a friendlier local cluster, and a few behaviour changes."
tags: [digest, release]
---

A digest of what changed in c8ctl since the 8.10 release. Items marked **(4.8 alpha)** are in the 4.8 alpha line of c8ctl (npm tag `alpha`) and are not in the stable release yet. Numbers link to pull requests.

## Getting started

- `c8ctl setup` is a guided wizard. It scaffolds a blueprint project and deploys an example process; `setup --remove` undoes it ([#781](https://github.com/camunda/c8ctl/pull/781), [#832](https://github.com/camunda/c8ctl/pull/832)). Preflight checks (4.8 alpha) ([#974](https://github.com/camunda/c8ctl/pull/974)).
- Camunda Modeler install, update and remove on macOS, Windows and Linux ([#729](https://github.com/camunda/c8ctl/pull/729), [#816](https://github.com/camunda/c8ctl/pull/816)).
- Short root help with topic pages, which is also easier for agents to read (4.8 alpha) ([#1196](https://github.com/camunda/c8ctl/pull/1196)).

## Runtime operations

- Process instances: suspend/resume, migrate and modify ([#629](https://github.com/camunda/c8ctl/pull/629), [#675](https://github.com/camunda/c8ctl/pull/675)). `create pi --startElementId` (4.8 alpha) ([#1139](https://github.com/camunda/c8ctl/pull/1139)).
- Process definitions: suspend/resume ([#880](https://github.com/camunda/c8ctl/pull/880)). Deleting definitions and resources (4.8 alpha) ([#1149](https://github.com/camunda/c8ctl/pull/1149)).
- Element-template migration with `element-template update` and `change`, including a bundled AI Agent v1 to v2 recipe (commit [51298d5](https://github.com/camunda/c8ctl/commit/51298d5)).
- Commands generated from the API specs, including `c8ctl hub` for the Hub Public API, plus cluster variables, secret references and new searches (4.8 alpha) ([#908](https://github.com/camunda/c8ctl/pull/908), [#922](https://github.com/camunda/c8ctl/pull/922), [#879](https://github.com/camunda/c8ctl/pull/879), [#932](https://github.com/camunda/c8ctl/pull/932), [#860](https://github.com/camunda/c8ctl/pull/860)).

## AI and agents

- `skills install/list/remove` for Camunda agent skills ([#776](https://github.com/camunda/c8ctl/pull/776)); `mcp install` and `mcp list` are now part of the default `mcp` plugin ([#819](https://github.com/camunda/c8ctl/pull/819)).
- `c8ctl chat` talks to a cluster over MCP, and the MCP proxy now forwards remote tool changes (4.8 alpha) ([#1180](https://github.com/camunda/c8ctl/pull/1180), [#1144](https://github.com/camunda/c8ctl/pull/1144)).

## Local cluster (c8run)

- `cluster start --port`, physical tenants, and more reliable stop/start with resumable downloads ([#722](https://github.com/camunda/c8ctl/pull/722), [#622](https://github.com/camunda/c8ctl/pull/622), [#883](https://github.com/camunda/c8ctl/pull/883), [#617](https://github.com/camunda/c8ctl/pull/617)).

## Config, plugins, output

- Setup, modeler, skills and MCP now ship as default plugins, with `uninstall` as the standard teardown verb ([#812](https://github.com/camunda/c8ctl/pull/812), [#829](https://github.com/camunda/c8ctl/pull/829)).
- `CAMUNDA_REST_ADDRESS` and `CAMUNDA_AUTH_STRATEGY` are now read from the environment ([#774](https://github.com/camunda/c8ctl/pull/774)).
- **Behaviour change:** selecting an unknown profile now errors instead of silently falling back ([#737](https://github.com/camunda/c8ctl/pull/737)).
- New global `--quiet` flag, and `--json` output no longer includes SDK log lines ([#762](https://github.com/camunda/c8ctl/pull/762), [#632](https://github.com/camunda/c8ctl/pull/632)).

## Try it

```bash
# stable
npm install @camunda8/cli -g
# 4.8 alpha
npm install @camunda8/cli@alpha -g

c8ctl setup
```

Full release notes are on the [releases page](https://github.com/camunda/c8ctl/releases).
