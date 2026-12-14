---
fixtures: session
env: C8CTL_MODELER_DIR=session/modeler
---

# Camunda Modeler connections as profiles

c8ctl reads the connections saved in Camunda Desktop Modeler (its
`settings.json`) and offers them as read-only profiles named
`modeler:<connection name>`. They are listed next to the c8ctl profiles, can be
made active with `c8 use profile` or selected for one command with
`--profile`, but cannot be removed through c8ctl.

Prerequisites: none (no cluster is contacted; connections are checked with
`--dry-run`). `C8CTL_MODELER_DIR` points c8ctl at the fixture
`session/modeler/settings.json`, which holds one self-managed connection,
`Local Dev`, at `http://modeler-local:8080/v2` with tenant `modeler-tenant`.

### The connection is listed with the modeler: prefix

```sh
c8 list profiles
```

```expect contains
modeler:Local Dev{{*}}http://modeler-local:8080/v2{{*}}modeler-tenant{{*}}Modeler
```

```expect contains
Modeler profiles (prefixed with "modeler:") are read-only
```

### The listing never shows the connection's password

```sh
c8 list profiles --json
```

```expect json
[{"Name": "modeler:Local Dev", "URL": "http://modeler-local:8080/v2", "Source": "Modeler"}]
```

```expect not-contains
modeler-secret-pw
```

### --profile selects the connection for one command

```sh
c8 list pi --profile "modeler:Local Dev" --dry-run
```

```expect json
{"url": "http://modeler-local:8080/v2/process-instances/search", "body": {"filter": {"tenantId": "modeler-tenant"}}}
```

### Use the connection as the active profile

```sh
c8 use profile "modeler:Local Dev"
```

```expect contains
Now using profile: modeler:Local Dev
```

### Which names the connection

```sh
c8 which profile
```

```expect exact
modeler:Local Dev
```

### Commands use the connection

```sh
c8 list pi --dry-run
```

```expect json
{"url": "http://modeler-local:8080/v2/process-instances/search", "body": {"filter": {"tenantId": "modeler-tenant"}}}
```

### A Modeler connection cannot be removed

```sh
c8 remove profile "modeler:Local Dev"
```

exit: 1

```expect contains stderr
Cannot remove Modeler profiles via c8ctl
```

### An unknown connection is not found

```sh
c8 use profile modeler:Nope
```

exit: 1

```expect contains stderr
Profile 'modeler:Nope' not found
```

### manual: Connections from a real Desktop Modeler

```sh
c8 list profiles
```

Without `C8CTL_MODELER_DIR`, on a machine with Camunda Desktop Modeler and at
least one saved connection (Linux `~/.config/camunda-modeler/settings.json`,
macOS `~/Library/Application Support/camunda-modeler/settings.json`, Windows
`%APPDATA%\camunda-modeler\settings.json`):

- Before Modeler imported its connections (no
  `connectionManagerPlugin.c8connectionsImported` in `settings.json`), every
  connection not taken over by a c8ctl profile (same id) is listed as
  `modeler:<name>`. Rename one in Modeler: the next `c8 list profiles` shows
  the new name. These legacy connections carry no profile id, so an active
  `modeler:<old name>` selection does not follow the rename; select it again.
- After the import, no `modeler:` entries are listed; the imported connections
  are c8ctl profiles. Renaming one keeps it active, because the session follows
  the profile id.
