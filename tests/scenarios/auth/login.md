# Log in and log out in the browser

`c8 auth login [<url>]` logs a user in through the browser and stores the
login in the data directory. `c8 auth logout [<url>]` removes one login, or
every login without a URL.

Prerequisites: none for the automated steps. The manual steps need a component
that offers user login, and a user of its identity provider.

### A login without a URL is for SaaS Hub

```sh
c8 auth login --dry-run --json
```

```expect json
{"command": "auth login", "kind": "hub"}
```

### A login for a new URL creates a profile

```sh
c8 auth login https://oc.example.com/v2 --client c8ctl --port 28160 --insecure --dry-run --json
```

```expect json
{"command": "auth login", "kind": "profile", "profile": "oc.example.com", "create": true}
```

### A URL without a scheme is refused

```sh
c8 auth login oc.example.com
```

exit: 1

```expect contains stderr
The URL must start with http:// or https://.
```

### Logout of a URL without a profile fails

```sh
c8 auth logout https://oc.example.com
```

exit: 1

```expect contains stderr
No profile uses https://oc.example.com
```

### Logout without a login succeeds

```sh
c8 auth logout
```

```expect contains
There are no logins
```

### manual: Log in to a Self-Managed cluster

```sh
c8 auth login https://camunda.example.com
```

The first time, it shows the exact issuer and the host and asks if you trust
them; the default answer is no. After yes, the browser opens the login page.
When you finished the login, the terminal prints `Logged in to profile` with
the profile's name, the URL and your user name.

### manual: Log out of it

```sh
c8 auth logout https://camunda.example.com
```

Prints `Logged out of profile` with the profile's name and the URL.

## Requests with a login

These steps use a second profile that also has its own credentials. Give it
credentials the cluster accepts, and use a user that may deploy.

### manual: Add a profile with its own credentials

```sh
c8 add profile login-check --baseUrl https://camunda.example.com/v2 --username demo --password demo
```

`c8 get topology --profile login-check` prints the topology.

### manual: Log in to that profile

```sh
c8 auth login --profile login-check
```

Prints `Logged in to profile` with `login-check` and your user name.

### manual: Deploy as the user

```sh
c8 deploy simple.bpmn --profile login-check
```

The deployment succeeds (`simple.bpmn` is in `tests/fixtures/`). From
Camunda 8.9 on, the cluster's audit log names your user, not `demo`.

### manual: Search as the user

```sh
c8 list process-definitions --profile login-check
```

Lists the process definition `simple-process`, if your user may read it.

### manual: A login that gives no token fails, without the other credentials

Remove the host from `auth-hosts.json` in the data directory first.

```sh
c8 list process-definitions --profile login-check
```

Exits with 1 and prints `The login of profile 'login-check' gave no token, so
the request was not sent`, although `demo` could run the search. Put the host
back afterwards.

### manual: After the logout, the profile uses its own credentials again

```sh
c8 auth logout --profile login-check
```

Prints `Logged out of profile` with `login-check`. Then
`c8 list process-definitions --profile login-check` succeeds again, as `demo`.
