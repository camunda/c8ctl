# Help, as text and as JSON

`c8 help` shows the command overview, `c8 help <verb>` the resources and
flags of a verb, `c8 help <topic>` a topic (profiles, env, …) and
`c8 <verb> <resource> --help` one command. With `--json` (or
`--output json`) every level is a JSON document that names the next help
commands to run, for agents.

Prerequisites: none (no cluster is contacted).

## Text

### The overview lists the profile and session commands

```sh
c8 help
```

```expect contains
Usage: c8ctl <verb> <resource> [args] [flags]
```

```expect contains
Profiles & session{{*}}add remove use which output
```

```expect contains
Other{{*}}completion{{*}}feedback help
```

### --help shows the same overview

```sh
c8 --help
```

```expect contains
Profiles & session{{*}}add remove use which output
```

### Help for a verb lists its resources

```sh
c8 help use
```

```expect contains
profile
```

```expect contains
tenant
```

### The profiles topic lists the profile commands and flags

```sh
c8 help profiles
```

```expect contains
add profile <name>
```

```expect contains
--baseUrl <baseUrl>
```

```expect contains
--from-env
```

### Help for one command shows its flags

```sh
c8 add profile --help
```

```expect contains
--clientSecret
```

```expect contains
--exactBaseUrl
```

### A verb without a resource lists its resources

```sh
c8 which
```

exit: 1

```expect contains
Usage: c8ctl which <resource>
```

```expect contains
profile, output
```

### --output text selects text help

```sh
c8 help completion --output text
```

```expect contains
c8ctl completion - Generate shell completion script
```

### manual: Help for an unknown topic fails

```sh
c8 help nosuch
```

The command prints `No detailed help available for: nosuch` and exits with
code 1, as other unknown commands do. Known bug: it exits with code 0
(https://github.com/camunda/c8ctl/issues/1255).

## JSON

### The overview as JSON

```sh
c8 help --json
```

```expect json
{"level": "root", "command": "c8ctl", "children": [{"name": "use"}, {"name": "which"}, {"name": "output"}, {"name": "completion"}, {"name": "feedback"}]}
```

### --output json selects JSON help

```sh
c8 help --output json
```

```expect json
{"level": "root", "command": "c8ctl"}
```

### A verb as JSON names the help of each resource

```sh
c8 help use --json
```

```expect json
{"level": "verb", "command": "c8ctl use", "children": [{"name": "profile", "help": "c8ctl use profile --help --json"}, {"name": "tenant"}], "next": ["c8ctl use profile --help --json"]}
```

### A topic as JSON

```sh
c8 help profiles --json
```

```expect json
{"level": "topic", "command": "c8ctl help profiles", "children": [{"name": "list"}, {"name": "add"}]}
```

### One command as JSON lists its flags

```sh
c8 add profile --help --json
```

```expect json
{"level": "resource", "command": "c8ctl add profile", "flags": [{"name": "--baseUrl", "type": "string"}, {"name": "--from-env", "type": "boolean"}, {"name": "--header", "multiple": true}]}
```

### An unknown --output value is rejected

```sh
c8 help --output yaml
```

exit: 1

```expect contains stderr
Invalid --output value: yaml. Use "json" or "text".
```

### Object.prototype words are unknown help topics

```sh
c8 help constructor
```

```expect contains
No detailed help available for: constructor
```

```expect not-contains stderr
TypeError
```

### An Object.prototype word is an unknown command

```sh
c8 constructor
```

exit: 1

```expect contains stderr
Unknown command: constructor
```

```expect not-contains stderr
TypeError
```

### help examples rejects an Object.prototype word as a verb

```sh
c8 help examples toString
```

exit: 1

```expect contains stderr
No verb or plugin named 'toString'
```
