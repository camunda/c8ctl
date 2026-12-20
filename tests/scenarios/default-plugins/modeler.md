# c8 modeler

`c8 modeler install|update|uninstall` manages Camunda Desktop Modeler
(Homebrew or a signed download on macOS, winget on Windows, `/usr/bin` as root
on Linux x64). `modeler remove` is an alias of `uninstall`.

Prerequisites: network access to the Desktop Modeler release index. The
automated steps only preview with `--dry-run` and change nothing, but on a
machine with an existing Modeler (a c8ctl-managed `/usr/bin` installation on
Linux, or a direct download on macOS) the preview reads the release index
before it reports what it would do. The manual steps change the machine's
Modeler installation.

## Phase 1: preview

### Dry run of an install

```sh
c8 modeler install --dry-run
```

```expect json
{"dryRun": true, "command": "modeler install"}
```

### Dry run of an update

```sh
c8 modeler update --dry-run
```

```expect json
{"dryRun": true, "command": "modeler update"}
```

### Dry run of an uninstall

```sh
c8 modeler uninstall --dry-run
```

```expect json
{"dryRun": true, "command": "modeler uninstall"}
```

## Phase 2: error handling

### No subcommand

```sh
c8 modeler
```

exit: 1

```expect contains stderr
Usage: c8ctl modeler <install|update|uninstall>
```

### An unknown subcommand

```sh
c8 modeler bogus
```

exit: 1

```expect contains stderr
Unknown command: modeler bogus
```

## Phase 3: on a real machine

### manual: Install Desktop Modeler

```sh
c8 modeler install
```

The latest stable Desktop Modeler is installed and starts; `.bpmn` files open
in it.

### manual: Update it

```sh
c8 modeler update
```

Modeler is updated with the method that installed it, or reports that it is up
to date.

### manual: Remove it

```sh
c8 modeler remove
```

What is removed depends on the platform:

- Linux: the installation c8ctl put under `/usr/bin` is removed and its file
  types are unregistered. A Modeler that c8ctl did not install is refused with
  `is not installed by c8ctl; refusing to remove it`.
- Windows: the winget package is uninstalled. A Modeler not installed with
  winget is refused with `is not installed with winget; refusing to remove it`.
- macOS: a Homebrew cask is removed with `brew uninstall --cask`. Otherwise
  the Camunda-signed app bundle is deleted, whether or not c8ctl installed
  it; an unsigned bundle is refused.

With no Modeler installed, the command reports that and changes nothing.
