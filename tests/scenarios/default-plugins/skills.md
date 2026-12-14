# c8 skills

`c8 skills install|list|uninstall` manages the Camunda AI coding skills in AI
harnesses through the GitHub CLI's `gh skill` commands (GitHub CLI 2.95+).
`skills remove` is an alias of `uninstall`.

Prerequisites: none for the automated steps; they stop before calling `gh`.
The manual steps need GitHub CLI 2.95+ and Claude Code or GitHub Copilot CLI.

## Phase 1: preview

### Dry run of an install

```sh
c8 skills install --harness claude-code --dry-run
```

```expect json
{"dryRun": true, "command": "skills install", "source": "camunda/skills", "harnesses": ["claude-code"]}
```

## Phase 2: error handling

### No harness is detected

The scenario's `HOME` is empty and `PATH` is cleared (so an installed
`claude` or `copilot` is not found), so no harness is found.

```sh
PATH= Path= c8 skills list
```

exit: 1

```expect contains stderr
No supported AI coding harness was detected.
```

### --skill-path must pair with the names

```sh
c8 skills uninstall camunda-c8ctl --skill-path /a --skill-path /b --harness claude-code --dry-run
```

exit: 1

```expect contains stderr
Provide --skill-path once for each positional skill name, in the same order; nothing was removed.
```

### An unknown subcommand

```sh
c8 skills bogus
```

exit: 1

```expect contains stderr
Unknown command: skills bogus
```

## Phase 3: with the GitHub CLI

### manual: Install the skills

```sh
c8 skills install --harness claude-code
```

The Camunda skills are installed under `~/.claude/skills`. Running it again
updates the same directories without duplicates.

### manual: List them

```sh
c8 skills list --json
```

Each installed Camunda skill is listed with its harness and path.

### manual: Preview removal

```sh
c8 skills uninstall --harness claude-code --dry-run
```

The skills that would be removed are listed; nothing is deleted.

### manual: Remove one skill

```sh
c8 skills remove camunda-c8ctl --harness claude-code --yes
```

Only `camunda-c8ctl` is removed. An unknown name fails before anything is
deleted.

### manual: Without a suitable GitHub CLI

With no `gh`, or a version older than 2.95, `c8 skills install` fails with a
message naming the required version, and exits 1.
