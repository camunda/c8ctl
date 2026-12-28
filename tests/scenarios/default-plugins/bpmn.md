---
fixtures: simple.bpmn, mini-process.bpmn
---

# c8 bpmn

`c8 bpmn lint` checks a BPMN diagram against `bpmnlint:recommended` and the
Camunda rules for the diagram's engine version; `c8 bpmn format` prints the
diagram as canonical XML, or rewrites it with `--in-place` (`-i`).

Prerequisites: none (no cluster is contacted). `simple.bpmn` is clean;
`mini-process.bpmn` has two unnamed events.

## Phase 1: lint

### A clean diagram

```sh
c8 bpmn lint simple.bpmn
```

```expect contains
No issues found.
```

### A clean diagram in JSON

```sh
c8 bpmn lint simple.bpmn --json
```

```expect json
{"issues": [], "errorCount": 0, "warningCount": 0}
```

### A diagram with problems

```sh
c8 bpmn lint mini-process.bpmn
```

exit: 1

```expect contains
label-required
```

```expect contains
2 problems (2 errors, 0 warnings)
```

### manual: Lint from stdin

```sh
c8 bpmn lint
```

Pipe the diagram in: `cat mini-process.bpmn | c8 bpmn lint`. The same two `label-required` errors are reported, and the exit code is 1.

## Phase 2: format

### Format prints canonical XML

```sh
c8 bpmn format simple.bpmn
```

```expect contains
<bpmn:process id="simple-process" isExecutable="true">
```

### Format in place

```sh
c8 bpmn format -i simple.bpmn
```

```expect exact
```

### The formatted file still lints clean

```sh
c8 bpmn lint simple.bpmn
```

```expect contains
No issues found.
```

### manual: Format from stdin

```sh
c8 bpmn format
```

Pipe the diagram in: `cat simple.bpmn | c8 bpmn format`. The canonical XML is printed to stdout.

## Phase 3: error handling

### A missing file

```sh
c8 bpmn lint missing.bpmn
```

exit: 1

```expect contains stderr
File not found: missing.bpmn
```

### Two files

```sh
c8 bpmn lint simple.bpmn mini-process.bpmn
```

exit: 1

```expect contains stderr
Unexpected argument: mini-process.bpmn
```

### No subcommand

```sh
c8 bpmn
```

exit: 1

```expect contains stderr
c8ctl bpmn requires a subcommand. Available: format, lint
```

```expect exact
```

### An unknown subcommand

```sh
c8 bpmn bogus
```

exit: 1

```expect contains stderr
Unknown subcommand 'bogus'. Available: format, lint
```

```expect exact
```
