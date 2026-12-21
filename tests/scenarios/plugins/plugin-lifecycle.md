---
fixtures: plugins/js-plugin, plugins/plugin-with-flags, plugins/not-a-plugin, plugins/plugin-depending-on-not-a-plugin, plugins/tarballs
---

# Plugin lifecycle: load, list, upgrade, downgrade, sync, unload, doctor

Plugins add commands to c8ctl. They are npm packages installed into the plugin
store (`<dataDir>/plugins`) and tracked in the plugin registry
(`<dataDir>/plugins.json`). This scenario loads two local fixture plugins from
`file://` sources, runs one of their commands, inspects them with `list plugin`
and `doctor plugin`, upgrades, downgrades, synchronizes and unloads them, and
checks the errors users hit on the way.

Prerequisites: npm on the `PATH` (c8ctl runs it against the plugin store). No
cluster and no network: both plugins come from the scenario's working
directory. Loading from the npm registry and the unregistered-plugin guard need
a registry or a prepared store and are `manual:` steps.

## Phase 1: an empty store

### No plugins installed

```sh
c8 list plugin
```

```expect contains
No c8ctl plugins installed
```

### doctor lists the built-in plugins and no collisions

```sh
c8 doctor plugin
```

```expect contains
c8ctl-plugin-feel
```

```expect contains
No plugin collisions detected.
```

### doctor --json

```sh
c8 doctor plugin --json
```

```expect json
{"loaded": [{"name": "c8ctl-plugin-feel", "commands": ["feel"]}], "collisions": [], "incompatible": [], "flagCollisions": []}
```

### Sync with nothing registered

```sh
c8 sync plugin
```

```expect contains
No plugins registered. Nothing to sync.
```

## Phase 2: load

### load without a name or --from fails

```sh
c8 load plugin
```

exit: 1

```expect contains stderr
Package name or URL required. Usage: c8 load plugin <name> or c8 load plugin --from <url>
```

### load with a URL as the name fails

```sh
c8 load plugin https://github.com/org/plugin
```

exit: 1

```expect contains stderr
Package name cannot be a URL. If you want to load from a URL, use the --from flag.
```

### load --from a path without a URL scheme fails

```sh
c8 load plugin --from ./plugins/js-plugin
```

exit: 1

```expect contains stderr
Invalid URL format. Accepted URL formats include file://, https://, git://
```

### load --from a source with credentials never prints the password

The source URL's password is redacted from both output streams, also when the
install fails (nothing listens on port 9, so npm cannot fetch it).

```sh
c8 load plugin --from https://user:s3cretPassw0rd@127.0.0.1:9/p.tgz
```

exit: 1

```expect contains
Loading plugin from: https://***@127.0.0.1:9/p.tgz
```

```expect not-contains stdout
s3cretPassw0rd
```

```expect not-contains stderr
s3cretPassw0rd
```

### load --from a package that is not a c8ctl plugin fails

A package without the `c8ctl` or `c8ctl-plugin` keyword is refused, removed
from the store again and not registered.

```sh
c8 load plugin --from {{cwdUrl}}/plugins/not-a-plugin
```

exit: 1

```expect contains stderr
c8ctl-test-not-a-plugin is not a c8ctl plugin
```

```expect contains stderr
It was not registered
```

### The refused package is not listed

```sh
c8 list plugin
```

```expect contains
No c8ctl plugins installed
```

### A plugin loaded from a directory keeps none of its dependencies in the store

npm links a plugin loaded from a directory and installs none of its
dependencies into the store, so a refused package it depends on is removed
like any other.

```sh
c8 load plugin --from {{cwdUrl}}/plugins/plugin-depending-on-not-a-plugin
```

```expect contains
Plugin loaded successfully from URL [Key: {{cwdUrl}}/plugins/plugin-depending-on-not-a-plugin]
```

### Loading the refused package removes it again

```sh
c8 load plugin --from {{cwdUrl}}/plugins/not-a-plugin
```

exit: 1

```expect contains stderr
c8ctl-test-not-a-plugin is not a c8ctl plugin
```

```expect contains stderr
It was not registered
```

```expect not-contains stderr
it stays in the plugin store
```

### Unloading the dependent plugin empties the store again

```sh
c8 unload plugin c8ctl-plugin-test-depends-on-not-a-plugin
```

```expect contains
Plugin unloaded successfully [Key: c8ctl-plugin-test-depends-on-not-a-plugin]
```

### The store is empty after the unload

```sh
c8 list plugin
```

```expect contains
No c8ctl plugins installed
```

### load a non-plugin by a relative path fails and cleans up

A positional path is installed under the name in its package.json, so c8ctl
refuses and removes that package, as for `--from`.

```sh
c8 load plugin ./plugins/not-a-plugin
```

exit: 1

```expect contains stderr
c8ctl-test-not-a-plugin is not a c8ctl plugin
```

```expect contains stderr
It was not registered
```

### load a plugin by a relative path registers its package name

```sh
c8 load plugin ./plugins/plugin-depending-on-not-a-plugin
```

```expect contains
Plugin loaded successfully
```

### The plugin is listed under its package name with an absolute file URL

```sh
c8 list plugin --json
```

```expect contains
"Name": "c8ctl-plugin-test-depends-on-not-a-plugin"
```

```expect contains
"Source": "file://{{*}}/plugins/plugin-depending-on-not-a-plugin"
```

### Unloading the plugin loaded by path

```sh
c8 unload plugin c8ctl-plugin-test-depends-on-not-a-plugin
```

```expect contains
Plugin unloaded successfully [Key: c8ctl-plugin-test-depends-on-not-a-plugin]
```

### manual: load by an absolute path and sync from another directory

Run `c8 load plugin "$PWD/plugins/js-plugin"` (on Windows, an absolute path
such as `C:\fixtures\js-plugin`), then `cd` to another directory and run
`c8 sync plugin`. The plugin is listed as `@c8ctl/sample-js-plugin` with a
`file://` source, and sync reinstalls it without errors. Unload it afterwards.

### load --from a local directory

```sh
c8 load plugin --from {{cwdUrl}}/plugins/js-plugin
```

```expect contains
Plugin loaded successfully from URL [Key: {{cwdUrl}}/plugins/js-plugin]
```

### load --from --force loads a second plugin

`--force` only matters while the store holds unregistered plugins; on a clean
store the load works as without it.

```sh
c8 load plugin --from {{cwdUrl}}/plugins/plugin-with-flags --force
```

```expect contains
Plugin loaded successfully from URL [Key: {{cwdUrl}}/plugins/plugin-with-flags]
```

### The plugin's command runs

```sh
c8 analyze sample
```

```expect contains
Analyzing with JavaScript plugin...
```

```expect contains
Arguments: sample
```

### Help lists the plugin's commands

```sh
c8 help plugins
```

```expect contains
Analyze processes and workflows
```

## Phase 3: list and doctor

### list shows both plugins

```sh
c8 list plugin
```

```expect contains
@c8ctl/sample-js-plugin
```

```expect contains
c8ctl-plugin-test-flags
```

```expect contains
{{cwdUrl}}/plugins/js-plugin
```

### list --json

```sh
c8 list plugin --json
```

```expect json
[{"Name": "@c8ctl/sample-js-plugin", "Version": "1.0.0", "Source": "{{cwdUrl}}/plugins/js-plugin"}, {"Name": "c8ctl-plugin-test-flags", "Version": "1.0.0"}]
```

### list --all

```sh
c8 list plugin --all
```

```expect contains
@c8ctl/sample-js-plugin
```

### list sorts in descending order and limits the rows

```sh
c8 list plugin --sortBy Name --desc --limit 1 --json
```

```expect json
[{"Name": "c8ctl-plugin-test-flags"}]
```

```expect json-length
1
```

### list sorts in ascending order

```sh
c8 list plugin --sortBy Name --asc --limit 1 --json
```

```expect json
[{"Name": "@c8ctl/sample-js-plugin"}]
```

```expect json-length
1
```

### list filters by install date

```sh
c8 list plugin --between 2001-01-01..2002-01-01 --dateField installedAt --json
```

```expect json-length
0
```

### doctor lists the loaded plugins and their flag collisions

`plugin-with-flags` declares flags that c8ctl reserves (`--verbose`,
`--profile`, the `-y` alias); doctor reports them and how they behave.

```sh
c8 doctor plugin
```

```expect contains
@c8ctl/sample-js-plugin       | analyze, validate, config
```

```expect contains
Plugin flags that collide with c8ctl global flags (3):
```

```expect contains
c8ctl-plugin-test-flags | test-collision          | --verbose          | reserved by c8ctl; never passed to the plugin (read it from ctx)
```

```expect contains
No plugin name or command collisions detected.
```

### doctor --json lists the loaded plugins and the flag collisions

```sh
c8 doctor plugin --json
```

```expect json
{"loaded": [{"name": "@c8ctl/sample-js-plugin", "commands": ["analyze", "validate", "config"]}], "collisions": [], "flagCollisions": [{"plugin": "c8ctl-plugin-test-flags", "command": "test-collision", "flag": "verbose", "kind": "name"}, {"plugin": "c8ctl-plugin-test-flags", "command": "test-short-collision", "flag": "label-value", "kind": "short", "short": "y"}]}
```

## Phase 4: upgrade and downgrade

### upgrade without a name fails

```sh
c8 upgrade plugin
```

exit: 1

```expect contains stderr
Plugin package required. Usage: c8 upgrade plugin <package>
```

### upgrade an unknown plugin fails

```sh
c8 upgrade plugin c8ctl-plugin-not-loaded
```

exit: 1

```expect contains stderr
Plugin "c8ctl-plugin-not-loaded" is not registered.
```

### upgrade a file plugin reinstalls it from its source

```sh
c8 upgrade plugin @c8ctl/sample-js-plugin
```

```expect contains
Plugin upgraded successfully [Key: @c8ctl/sample-js-plugin]
```

### upgrade --force

```sh
c8 upgrade plugin c8ctl-plugin-test-flags --force
```

```expect contains
Plugin upgraded successfully [Key: c8ctl-plugin-test-flags]
```

### upgrade a file plugin to a version fails

A file source has no versions to choose from.

```sh
c8 upgrade plugin @c8ctl/sample-js-plugin 1.2.0
```

exit: 1

```expect contains stderr
Cannot upgrade file-based plugin "@c8ctl/sample-js-plugin" to a specific version.
```

### downgrade without a version fails

```sh
c8 downgrade plugin @c8ctl/sample-js-plugin
```

exit: 1

```expect contains stderr
Plugin version required.
```

### downgrade an unknown plugin fails

```sh
c8 downgrade plugin c8ctl-plugin-not-loaded 1.0.0
```

exit: 1

```expect contains stderr
Plugin "c8ctl-plugin-not-loaded" is not registered.
```

### downgrade a file plugin fails

```sh
c8 downgrade plugin @c8ctl/sample-js-plugin 0.9.0 --force
```

exit: 1

```expect contains stderr
Cannot downgrade file-based plugin "@c8ctl/sample-js-plugin" by version.
```

### manual: load, upgrade and downgrade a plugin from the npm registry

Needs the npm registry and a published plugin with at least two versions
(here `c8ctl-plugin-example`; use any published c8ctl plugin).

```sh
c8 load plugin c8ctl-plugin-example
```

Check that `c8 list plugin` shows it with the npm package name as its source,
`c8 upgrade plugin c8ctl-plugin-example` installs the latest version,
`c8 downgrade plugin c8ctl-plugin-example <older version>` installs that
version (the Version column changes), and
`c8 load plugin c8ctl-plugin-does-not-exist-xyz` fails with exit code 1 and
"Check that the plugin name/URL is correct and you have network access".

### manual: two HTTP sources that differ only by a trailing slash

Needs an HTTP server that serves a different plugin tarball at
`"http://localhost:$PORT/a"` and at `"http://localhost:$PORT/a/"`. Run the
check in a fresh data directory (`export C8CTL_DATA_DIR="$(mktemp -d)"`) so it
cannot alter an existing plugin store.

Run `c8 load plugin --from "http://localhost:$PORT/a"`, then
`c8 load plugin --from "http://localhost:$PORT/a/"`, then each of the two
commands once more. Check that every load succeeds and `c8 list plugin --json`
shows each plugin with its own source: one with `/a` and one with `/a/`.

### manual: a registered source with credentials is redacted everywhere

Needs a plugin registry that holds a source with credentials; `load plugin
--from` would fail to fetch it. In a fresh data directory
(`export C8CTL_DATA_DIR="$(mktemp -d)"`), write `"$C8CTL_DATA_DIR/plugins.json"`
with one plugin, `@c8ctl/sample-js-plugin`, whose `source` is
`http://user:pw-SECRET@127.0.0.1:9/p.tgz`. Run `c8 list plugin`,
`c8 list plugin --json`, `c8 sync plugin`,
`c8 upgrade plugin @c8ctl/sample-js-plugin` (also with `--json`) and
`c8 downgrade plugin @c8ctl/sample-js-plugin 0.9.0` (also with `--json`).
Capture stdout and stderr unmodified (e.g. `2>err.txt >out.txt`) and check
that no line of either stream, npm's own `npm error` lines included, contains
`pw-SECRET`, and that `list` and `sync` show the source as
`http://***@127.0.0.1:9/p.tgz`. Repeat with the source
`https://127.0.0.1:9/p.tgz?auth=Bearer tok-SECRET` and check that `tok-SECRET`
appears in neither stream either. Repeat once more with token-only userinfo,
`https://tok-SECRET@127.0.0.1:9/p.tgz`, and with a query token,
`https://127.0.0.1:9/p.tgz?token=tok-SECRET`, and check that `tok-SECRET`
appears in neither unmodified stream.

## Phase 5: sync

### sync rebuilds the registered plugins

```sh
c8 sync plugin
```

```expect contains
Synced: 2 plugin(s)
```

```expect contains
All plugins synced successfully!
```

### sync --force

```sh
c8 sync plugin --force
```

```expect contains
All plugins synced successfully!
```

## Phase 6: reload from a tarball

A `.tgz` source does not name its package, so c8ctl reads the name from the
tarball's `package.json`. Reloading an installed tarball must keep the registry
entry on that package and leave the other plugins' sources alone
(https://github.com/camunda/c8ctl/issues/1274).

### load --from a local tarball

```sh
c8 load plugin --from {{cwdUrl}}/plugins/tarballs/c8ctl-sample-js-plugin-1.0.0.tgz
```

```expect contains
Plugin loaded successfully from URL [Key: {{cwdUrl}}/plugins/tarballs/c8ctl-sample-js-plugin-1.0.0.tgz]
```

### reload the same tarball

```sh
c8 load plugin --from {{cwdUrl}}/plugins/tarballs/c8ctl-sample-js-plugin-1.0.0.tgz
```

```expect contains
Plugin loaded successfully from URL [Key: {{cwdUrl}}/plugins/tarballs/c8ctl-sample-js-plugin-1.0.0.tgz]
```

### the tarball plugin and the other plugin keep their own sources

```sh
c8 list plugin --json
```

```expect json
[{"Name": "@c8ctl/sample-js-plugin", "Source": "{{cwdUrl}}/plugins/tarballs/c8ctl-sample-js-plugin-1.0.0.tgz"}, {"Name": "c8ctl-plugin-test-flags", "Source": "{{cwdUrl}}/plugins/plugin-with-flags"}]
```

```expect json-length
2
```

### the tarball plugin's command runs

```sh
c8 analyze sample
```

```expect contains
Analyzing with JavaScript plugin...
```

## Phase 7: unload

### unload without a name fails

```sh
c8 unload plugin
```

exit: 1

```expect contains stderr
Plugin package required. Usage: c8 unload plugin <package>
```

### unload an unknown plugin fails

```sh
c8 unload plugin c8ctl-plugin-not-loaded
```

exit: 1

```expect contains stderr
Plugin "c8ctl-plugin-not-loaded" is neither registered nor installed in the global plugins directory.
```

### unload a plugin

```sh
c8 unload plugin @c8ctl/sample-js-plugin
```

```expect contains
Plugin unloaded successfully [Key: @c8ctl/sample-js-plugin]
```

### unload --force

```sh
c8 unload plugin c8ctl-plugin-test-flags --force
```

```expect contains
Plugin unloaded successfully [Key: c8ctl-plugin-test-flags]
```

### The store is empty again

```sh
c8 list plugin
```

```expect contains
No c8ctl plugins installed
```

### The plugin's command is gone

```sh
c8 help plugins
```

```expect not-contains
Analyze processes and workflows
```

### manual: the store guard and --force with an unregistered plugin

Prepare an unregistered (limbo) plugin: load a plugin from a file source, then
delete its entry from `<dataDir>/plugins.json` (the plugin stays in
`<dataDir>/plugins/node_modules`).

```sh
c8 unload plugin <name>
```

Check that:

- `c8 list plugin` shows it as `⚠ Not in registry (limbo)`.
- `c8 load plugin --from file://<other plugin>` fails with exit code 1 and
  "Not modifying the plugin store: it holds unregistered plugin(s) <name>";
  with `--force` it warns and loads.
- `c8 unload plugin <name>` fails with exit code 1 and "is installed in
  node_modules but not in the registry (limbo state)"; with `--force` it
  removes the plugin's directory and nothing else.

### manual: a conflicting dependency spec keeps an unregistered plugin blocking

Prepare an unregistered plugin B in `<dataDir>/plugins/node_modules/B` and two
registered plugins that both depend on it: A1 with a tarball spec
(`"B": "file:./B.tgz"`, which npm keeps B for) and A2 with a directory spec
(`"B": "file:../B"`, which npm does not). Repeat with the two specs swapped
between A1 and A2, so the store walk meets them in the other order.

Check that, in both orders:

- `c8 load plugin --from file://<other plugin>` fails with exit code 1 and
  "Not modifying the plugin store: it holds unregistered plugin(s) B", and
  `<dataDir>/plugins/node_modules` is unchanged (B, A1 and A2 still there).
- Only then, with `--force`, it warns and loads.

### manual: forced removal keeps what other store packages need

Prepare a registered plugin A whose `package.json` lists an unregistered plugin
B in `dependencies` (B installed at `<dataDir>/plugins/node_modules/B`), and a
second case where B is needed only by a package nested in
`<dataDir>/plugins/node_modules/A/node_modules/`.

Check that:

- `c8 unload plugin B --force` fails with exit code 1, names the dependent
  ("<A or the nested package> depends on it") and leaves B in place, in both
  cases.
- B does not block other store operations: `c8 load plugin --from file://<other
  plugin>` succeeds without `--force`, because npm keeps B for A.
- With a source that does not name its package (an `https://…/x.tgz` tarball),
  B blocks again: the replaced plugin is unknown, so no dependency is exempt.

### manual: npm's own plan overrides the dependency exemption

Prepare the store from the previous scenario: a registered plugin A whose
`package.json` lists the unregistered plugin B in `dependencies`, with B
hoisted at `<dataDir>/plugins/node_modules/B`. The guard asks npm for a dry run
of the operation; npm's plan, not the dependency model, decides whether B is
safe.

Check that:

- A plan that keeps the hoisted B does not block: loading a plugin C whose
  dependencies do not touch B (`c8 load plugin --from file://<C>`) succeeds
  without `--force`, and B stays in `node_modules/B`.
- A plan that removes or replaces the hoisted B blocks: load a plugin D that
  depends on a different version of B than A's range allows, or on a
  different package named B, so npm moves or replaces the hoisted copy.
  `c8 load plugin --from file://<D>` fails with exit code 1 and
  "Not modifying the plugin store: it holds unregistered plugin(s) B", and B
  is unchanged. The same holds for `c8 upgrade plugin D` and
  `c8 downgrade plugin D <version>` when the new version brings the conflict.
- `--force` overrides it: `c8 load plugin --from file://<D> --force` warns
  "Modifying the plugin store although it holds unregistered plugin(s) B
  (--force)" and loads D.

### manual: a TypeScript-only plugin loads from a directory but not from a tarball

Prepare a plugin whose only manifest is `c8ctl-plugin.ts` (no
`c8ctl-plugin.js`), with a command `hello`. Node.js cannot strip types from a
file inside `node_modules`, so only a directory plugin may ship TypeScript.

Check that:

- `npm pack` the plugin and run `c8 load plugin --from file://<tarball>`: it
  fails with exit code 1 and "<name> is not a c8ctl plugin: it needs a
  c8ctl-plugin.js …" (a c8ctl-plugin.ts only loads from a plugin directory), and
  `c8 list plugins` does not show it as installed.
- `c8 load plugin --from file://<plugin directory>` succeeds, `c8 list plugins`
  shows it, and `c8 hello` runs the plugin's command.
