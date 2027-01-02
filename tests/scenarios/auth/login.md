# Log in and log out in the browser

`c8 auth login [<url>]` logs a user in through the browser and stores the
login in the data directory. `c8 auth logout [<url>]` removes one login, or
every login without a URL.

Prerequisites: none for the automated steps. The manual steps need a component
that offers user login, and a user of its identity provider.

A Self-Managed cluster offers it from Camunda 8.11.0-alpha3 on, with these
settings under `camunda.security.authentication`:

- `method: OIDC`, and under `oidc`: `type: public`, `advertise: true`, and the
  `client-id`, `issuer-uri` and `audiences` of a public client.
- At the identity provider, that client allows the authorization code flow with
  PKCE and the redirect URIs `http://127.0.0.1:<port>/callback` for the ports
  28160 to 28164 (c8ctl uses a free one; `--port` selects one).

`https://camunda.example.com/.well-known/camunda-auth` then lists the client.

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
Without a terminal it does not ask: it exits with 1 and prints the entry to add
to `auth-hosts.json`.
When you finished the login, the terminal prints `Logged in to profile` with
the profile's name, the URL and your user name.

### manual: Log out of it

```sh
c8 auth logout https://camunda.example.com
```

Prints `Logged out of profile` with the profile's name and the URL.

## Requests with a login

These steps use a second profile that also has its own credentials. Give it
credentials the cluster accepts, and use a user that may deploy. A cluster that
offers user login uses OIDC, so these are the credentials of a confidential
client (`machine` here), not a user name and password. That client needs its own
permission to read process definitions: without it, the last step lists nothing.

### manual: Add a profile with its own credentials

```sh
c8 add profile login-check --baseUrl https://camunda.example.com/v2 --clientId machine --clientSecret <secret> --audience <audience> --oAuthUrl <token endpoint>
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
Camunda 8.9 on, the cluster's audit log names your user, not `machine`:
`c8 cluster-api audit-logs search --profile login-check`.

### manual: Search as the user

```sh
c8 list process-definitions --profile login-check
```

Lists the process definition `simple-process`, if your user may read it.

### manual: Search after the access token expired

Wait until the access token's lifetime is over (a short one at the identity
provider saves time), then search again.

```sh
c8 list process-definitions --profile login-check
```

Lists the process definition again, without a new login: c8ctl refreshed the
token.

### manual: A login that gives no token fails, without the other credentials

Remove the host from `auth-hosts.json` in the data directory first.

```sh
c8 list process-definitions --profile login-check
```

Exits with 1 and prints `The login of profile 'login-check' gave no token, so
the request was not sent`, although `machine` could run the search.
`c8 deploy simple.bpmn --profile login-check` fails with the same message, and
with no advice about the file. Put the host back afterwards.

### manual: A session that ended at the identity provider needs a new login

End your user's sessions at the identity provider and wait until the access
token expired.

```sh
c8 list process-definitions --profile login-check
```

Exits with 1 and prints `Run 'c8ctl auth login --profile "login-check"' to log
in again`. Log in again before the next step.

### manual: After the logout, the profile uses its own credentials again

```sh
c8 auth logout --profile login-check
```

Prints `Logged out of profile` with `login-check`. Then
`c8 list process-definitions --profile login-check` succeeds again, as `machine`.
