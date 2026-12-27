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
