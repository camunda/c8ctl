# Output mode

`c8 output json` and `c8 output text` save the output mode for the session;
`c8 which output` shows it. `--json` selects JSON for one command without
changing the saved mode, and `C8CTL_OUTPUT_MODE` overrides the saved mode for
the commands it is set for.

Prerequisites: none (no cluster is contacted).

### The default mode is text

```sh
c8 which output
```

```expect exact
text
```

### Without a mode, output shows the current one

```sh
c8 output
```

```expect contains
Current output mode: text
```

```expect contains
Available modes: json|text
```

### --json selects JSON for one command

```sh
c8 list profiles --json
```

```expect json
[{"Name": "local", "URL": "http://localhost:8080/v2"}]
```

### --json does not change the saved mode

```sh
c8 which output
```

```expect exact
text
```

### Switch to JSON

```sh
c8 output json
```

```expect contains stderr
{"status":"success","message":"Output mode set to: json"}
```

### Commands now print JSON

```sh
c8 list profiles
```

```expect json
[{"Name": "local", "URL": "http://localhost:8080/v2"}]
```

### Errors are JSON too

```sh
c8 use profile nope
```

exit: 1

```expect contains stderr
{"status":"error","message":"Failed to use profile"
```

### manual: which output prints the mode on stdout in JSON mode

```sh
c8 which output
```

The mode is the command's answer, so it is printed on stdout (as it is in
text mode): `{"status":"info","message":"json"}`, like `c8 --version`. Known
bug: in JSON mode it goes to stderr and stdout is empty, and the same holds
for `c8 which profile`
(https://github.com/camunda/c8ctl/issues/1254).

### C8CTL_OUTPUT_MODE=text overrides the saved JSON mode

```sh
C8CTL_OUTPUT_MODE=text c8 list profiles
```

```expect contains
Name{{*}}URL{{*}}Tenant{{*}}Source
```

### Switch back to text

```sh
c8 output text
```

```expect contains
Output mode set to: text
```

### C8CTL_OUTPUT_MODE=json overrides the saved text mode

```sh
C8CTL_OUTPUT_MODE=json c8 list profiles
```

```expect json
[{"Name": "local"}]
```

### The saved mode is text again

```sh
c8 which output
```

```expect exact
text
```

### An unknown mode is rejected

```sh
c8 output xml
```

exit: 1

```expect contains stderr
Invalid output mode: xml. Must be 'json' or 'text'
```

### The mode is unchanged after the error

```sh
c8 which output
```

```expect exact
text
```
