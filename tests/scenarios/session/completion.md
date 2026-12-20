# Shell completion

`c8 completion <bash|zsh|fish>` prints a completion script;
`c8 completion install` writes it to the data directory and adds a line that
loads it to the shell's startup file. The scripts ask the CLI itself what can
come next with the completion query `c8 complete --line …` (or
`--tokens …`).

Prerequisites: none (no cluster is contacted). The scenario runs with a
temporary home directory, so `install` writes only there.

## Scripts

### bash

```sh
c8 completion bash
```

```expect contains
# c8ctl bash completion
```

```expect contains
c8ctl-completion-version:
```

### zsh

```sh
c8 completion zsh
```

```expect contains
#compdef c8ctl c8
```

### fish

```sh
c8 completion fish
```

```expect contains
# c8ctl fish completion
```

### A shell is required

```sh
c8 completion
```

exit: 1

```expect contains stderr
Shell type required. Usage: c8 completion <bash|zsh|fish>
```

### An unknown shell is rejected

```sh
c8 completion pwsh
```

exit: 1

```expect contains stderr
Unknown shell: pwsh. Supported shells: bash, zsh, fish.
```

## Install

### A dry run shows where it would write

```sh
c8 completion install --shell zsh --dry-run
```

```expect json
{"dryRun": true, "detectedShell": "zsh", "rcAlreadyConfigured": false}
```

```expect contains
completions{{*}}c8ctl.zsh
```

### Install for zsh

```sh
c8 completion install --shell zsh
```

```expect contains
Completion script written to {{*}}c8ctl.zsh
```

```expect contains
Added source line to {{*}}.zshrc
```

### Installing again leaves the startup file alone

```sh
c8 completion install --shell zsh
```

```expect contains
RC file already configured: {{*}}.zshrc
```

### An unsupported shell is rejected

```sh
c8 completion install --shell tcsh
```

exit: 1

```expect contains stderr
Unsupported shell: tcsh. Supported shells: bash, zsh, fish
```

### Without --shell, the shell must be detectable

```sh
c8 completion install
```

exit: 1

```expect contains stderr
Could not detect shell. Specify with: c8ctl completion install --shell <bash|zsh|fish>
```

### manual: Completion works in a shell

```sh
c8 completion install
```

In bash, zsh and fish (with `SHELL` set): the shell is detected, and after
restarting it, typing `c8 use pro<TAB>` completes `profile`, and
`c8 use profile --<TAB>` offers `--none`. After upgrading c8ctl, the next
command refreshes the installed script (its `c8ctl-completion-version` line
shows the new version).

## The completion query

### --line lists what can come next

```sh
c8 complete --line "c8ctl use pro"
```

```expect exact
profile
profiles
```

### As JSON, the query explains its candidates

```sh
c8 complete --json --line "c8ctl use pro"
```

```expect json
{"tokens": ["c8ctl", "use"], "current": "pro", "position": "resource", "candidates": [{"value": "profile", "kind": "resource"}]}
```

### --tokens takes the completed words

```sh
c8 complete --tokens "c8ctl,use"
```

```expect contains
tenant
```

### Flags are completed with their description

```sh
c8 complete --line "c8ctl use profile --n"
```

```expect contains
--none	Clear active profile/tenant
```

### help by verb offers the verb's resources

```sh
c8 complete --line "c8ctl help list "
```

```expect contains
process-instance
```

### help by resource offers the verbs that take it

```sh
c8 complete --line "c8ctl help pi "
```

```expect contains
cancel	Cancel resource
```

### help by alias completes like the verb

```sh
c8 complete --line "c8ctl menu list "
```

```expect contains
process-instance
```

### The shell scripts complete help topics after flags

```sh
c8 completion bash
```

```expect contains
'help:list'|'menu:list')
```

### The fish script offers help topics only at the topic position

```sh
c8 completion fish
```

```expect contains
__fish_seen_subcommand_from help menu; and test (count (__c8ctl_positionals)) -eq 1
```
