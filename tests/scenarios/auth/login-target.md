---
profile: team https://camunda.example.com/v2
profile: plain https://plain.example.com/v2
login: team demo
use-profile: team
---

# Show whose login a command uses

Where c8ctl shows the target of a command, it also names the user and the
component of the profile's stored login. The line goes to stderr, so scripts
that read stdout see no change, and `--quiet` hides it.

Prerequisites: none for the automated steps. The manual steps need a terminal
and the login of [Log in and log out in the browser](login.md).

### A dry run names the user and the component on stderr

```sh
c8 get topology --profile team --dry-run
```

```expect contains stderr
Uses the login of user 'demo' at https://camunda.example.com
```

```expect not-contains
the login of
```

```expect not-contains stderr
scenario-access-token
```

### In JSON mode, stdout is still only the request

```sh
c8 get topology --profile team --dry-run --json
```

```expect json
{"dryRun": true, "method": "GET", "url": "https://camunda.example.com/v2/topology"}
```

```expect json stderr
{"status": "info", "message": "Uses the login of user 'demo' at https://camunda.example.com"}
```

### The active profile's name stays the whole answer on stdout

```sh
c8 which profile
```

```expect exact
team
```

```expect contains stderr
Uses the login of user 'demo' at https://camunda.example.com
```

### --quiet hides the line

```sh
c8 which profile --quiet
```

```expect exact
team
```

```expect exact stderr
```

### The list names the profiles with a login

```sh
c8 list profiles
```

```expect not-contains
the login of
```

```expect contains stderr
Profile 'team' uses the login of user 'demo' at https://camunda.example.com
```

```expect not-contains stderr
Profile 'plain'
```

### A profile without a login shows no line

```sh
c8 get topology --profile plain --dry-run
```

```expect not-contains stderr
the login of
```

### manual: The choices name the login, also for a Modeler connection

Log in to a profile, and to a connection of Desktop Modeler with
`c8 auth login --profile "modeler:<name>"`. Then run this in a terminal:

```sh
c8 use profile
```

Both choices end with `(login of user '<your user>' at <URL>)`. The profile
choices of `c8 deploy` show the same.
