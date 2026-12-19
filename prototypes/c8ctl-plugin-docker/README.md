# c8ctl-plugin-docker — PROTOTYPE, not wired

> **Status: contract-review prototype for [camunda/smx#238](https://github.com/camunda/smx/issues/238), chunk 3.**
> It is not a default plugin, nothing loads or installs it, and it changes no c8ctl behavior.
> It has no menu code and no hook into `c8 cluster start`: how the Docker runtime plugs into
> c8ctl is still open with Peter Bojtos's pod, and this folder exists to make that review concrete.

It lives in `prototypes/`, outside `default-plugins/`, so the plugin loader never discovers it and
`npm run lint`, `typecheck`, the unit suite and the npm package (`files`) all leave it out.

## Shape

| Piece | Where | What it shows |
| --- | --- | --- |
| Manifest | `package.json` | A separate top-level plugin (`c8ctl-plugin-docker`), with the default minor, the Compose file name and the release URL template under `c8ctl`. |
| Start | `c8ctl-plugin.js` | Pulls the **released** Compose zip for the chosen minor from camunda-distributions (`docker-compose-<minor>` release; nothing is bundled or generated), then runs `docker compose … --profile <p> up -d --wait`. |
| Flags → profile | `profiles.js` | `--with` style. The Orchestration Cluster + Connectors are one unit that is always on (`cluster`/`connectors` are accepted and change nothing). |
| Status / stop | `profiles.js` | `status` → `docker compose ps`; `stop` → `docker compose stop` (keeps data); `stop --purge` → `docker compose down -v`. |

| `--with` | Compose profile of `docker-compose-profiles.yaml` |
| --- | --- |
| *(nothing)* | `light` — cluster + Connectors, H2, demo/demo, 8080 / 26500, Connectors 8086 |
| `hub`, `optimize`, `hub,optimize` | `full` (the released file ships Hub and Optimize together; a single one prints a note) |
| `hub-only` | `hub-only` — standalone Hub, no cluster; cannot be combined |

## Try it by hand

Needs the profiles file in a published `docker-compose-<minor>` release (camunda-distributions chunk 2).

```sh
node --test prototypes/c8ctl-plugin-docker/profiles.test.js
c8 load plugin --from file:///<checkout>/prototypes/c8ctl-plugin-docker
c8 cluster-docker start 8.10 --dry-run          # prints the URL, profile and docker command
c8 cluster-docker start 8.10 --with hub,optimize
c8 cluster-docker status
c8 cluster-docker stop --purge
c8 unload plugin c8ctl-plugin-docker
```

## Open contract questions (for the review with Peter's pod)

1. **Entry point.** Here the plugin owns its own `cluster-docker` command. The epic wants `c8 cluster start --runtime docker`; that needs the chunk 1a runtime seam, which is not designed yet.
2. **`--with hub`.** The epic text reads `--with hub` as hub-only (cluster unticked), but also calls the cluster unit untickable. This prototype reads `--with hub` as cluster + Hub (`full`) and spells the standalone mode `--with hub-only`. Which reading is the contract?
3. **Profiles vs. ticks.** The Compose artifact has three shapes (light, full, hub-only), not a free combination; Hub without Optimize (or the reverse) is not available. Is a note enough, or should the menu only offer the three shapes?
4. **Integrity and extraction.** The release carries a cosign bundle; verification before extraction is a TODO here. Extraction shells out to `unzip` or a zip-capable `tar`; a Linux host without `unzip` (GNU tar cannot read zip) fails with a clear message. A real plugin should extract in-process.
5. **State and shared verbs.** The prototype keeps `{version, profile}` in `<user data dir>/docker/state.json` so `status`/`stop` find the stack. The epic's shared status/logs/stop and the project file (`.c8ctl/cluster.yaml`) would replace this.
6. **Ports.** Connectors use 8086 (C8Run and the released Compose file). The Helm/kind port-forward convention is 8088.
