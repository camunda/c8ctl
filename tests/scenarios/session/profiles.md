---
fixtures: session
---

# Profiles: add, list, use, which and remove

`c8 add profile` stores a cluster connection under a name, `c8 list profiles`
shows the stored profiles, `c8 use profile` makes one active for the session,
`c8 which profile` names the active one and `c8 remove profile` deletes it.

Ported from the April manual test plan
(https://github.com/camunda/c8ctl/issues/196). No cluster is contacted: the
connection a profile selects is checked with `--dry-run`, which prints the
request URL and body without sending it.

Prerequisites: none. The fixture directory `session/` holds `staging.env`, a
`.env` file for `--from-file`.

## Phase 1: add profiles

### Add a profile with basic auth

```sh
c8 add profile dev --baseUrl http://dev.example.com:8080/v2 --username demo --password demo
```

```expect contains
Profile 'dev' added
```

### Add an OAuth profile with every connection flag

```sh
c8 add profile prod --baseUrl https://prod.example.com --clientId prod-client --clientSecret prod-secret --audience camunda-api --oAuthUrl https://auth.example.com/oauth/token --scope "my-scope" --defaultTenantId prod-tenant
```

```expect contains
Profile 'prod' added
```

### Add a gateway profile with headers and an exact base URL

```sh
c8 add profile gateway --baseUrl https://gateway.example.com/camunda-api --header "X-Api-Key: secret-key" --exactBaseUrl
```

```expect contains
Profile 'gateway' added
```

```expect contains
Headers: X-Api-Key
```

```expect contains
Base URL used exactly as given (no /v2 suffix appended)
```

```expect not-contains
secret-key
```

### Add a profile from a .env file

```sh
c8 add profile staging --from-file session/staging.env
```

```expect contains
Profile 'staging' added (from session/staging.env)
```

```expect contains
Base URL: http://staging.example.com:8080/v2
```

```expect contains
Auth: Basic auth
```

### Add a profile from the environment

```sh
CAMUNDA_BASE_URL=http://from-env.example.com/v2 c8 add profile envprofile --from-env
```

```expect contains
Profile 'envprofile' added (from environment)
```

```expect contains
Base URL: http://from-env.example.com/v2
```

### Credentials in a base URL are not echoed

```sh
CAMUNDA_BASE_URL=http://demo:canary-pw-1345@creds.example.com/v2 c8 add profile credsprofile --from-env
```

```expect contains
Profile 'credsprofile' added (from environment)
```

```expect not-contains
canary-pw-1345
```

### Credentials in a base URL are not echoed in JSON mode

```sh
CAMUNDA_BASE_URL=http://demo:canary-pw-1345@creds.example.com/v2 c8 add profile credsjson --from-env --json
```

```expect not-contains
canary-pw-1345
```

```expect not-contains stderr
canary-pw-1345
```

```expect contains stderr
Base URL:
```

### Listing profiles hides base URL credentials

```sh
c8 list profiles
```

```expect contains
credsprofile
```

```expect not-contains
canary-pw-1345
```

### Listing profiles in JSON mode hides base URL credentials

```sh
c8 list profiles --json
```

```expect not-contains
canary-pw-1345
```

### A profile needs a name

```sh
c8 add profile
```

exit: 1

```expect contains stderr
Profile name required. Usage: c8 add profile <name>
```

### A missing .env file is an error

```sh
c8 add profile broken --from-file session/missing.env
```

exit: 1

```expect contains stderr
Failed to add profile
```

```expect contains stderr
File not found: session/missing.env
```

## Phase 2: list profiles

### List shows every profile with its URL and tenant

```sh
c8 list profiles
```

```expect contains
Name{{*}}URL{{*}}Tenant{{*}}Source
```

```expect contains
dev{{*}}http://dev.example.com:8080/v2{{*}}<default>{{*}}c8ctl
```

```expect contains
prod{{*}}https://prod.example.com{{*}}prod-tenant{{*}}c8ctl
```

```expect contains
staging{{*}}http://staging.example.com:8080/v2{{*}}staging-tenant{{*}}c8ctl
```

### List never prints secrets

```sh
c8 list profiles
```

```expect not-contains
prod-secret
```

```expect not-contains
secret-key
```

### List as JSON

```sh
c8 list profiles --json
```

```expect json
[{"Name": "dev", "URL": "http://dev.example.com:8080/v2", "Tenant": "<default>", "Source": "c8ctl"}, {"Name": "prod", "Tenant": "prod-tenant"}]
```

### List with --all

```sh
c8 list profiles --all
```

```expect contains
envprofile
```

### --limit limits the number of profiles

```sh
c8 list profiles --limit 1 --json
```

```expect json-length
1
```

### --sortBy and --asc sort the profiles

```sh
c8 list profiles --sortBy Name --asc --limit 1 --json
```

The first profile by name is `credsjson` (of `credsjson`, `credsprofile`,
`dev`, `envprofile`, `gateway`, `local`, `prod`, `staging`).

```expect json
[{"Name": "credsjson"}]
```

```expect json-length
1
```

### --desc sorts the profiles in reverse

```sh
c8 list profiles --sortBy Name --desc --limit 1 --json
```

```expect json
[{"Name": "staging"}]
```

```expect json-length
1
```

### Add a profile with a numeric name

```sh
c8 add profile 9 --baseUrl http://localhost:8080/v2
```

### Add a second, larger numeric name

```sh
c8 add profile 10 --baseUrl http://localhost:8080/v2
```

### Mixed numeric and text names sort in one order

```sh
c8 list profiles --sortBy Name --asc --limit 1 --json
```

Numeric names come before text names and sort by value, whatever order
they were added in.

```expect json
[{"Name": "9"}]
```

```expect json-length
1
```

### Mixed names sort in reverse with --desc

```sh
c8 list profiles --sortBy Name --desc --limit 1 --json
```

Text names come first in reverse, so the numeric names never lead.

```expect json
[{"Name": "staging"}]
```

```expect json-length
1
```

### Remove the first numeric profile

```sh
c8 remove profile 9
```

### Remove the second numeric profile

```sh
c8 remove profile 10
```

### --between and --dateField are rejected for profiles

```sh
c8 list profiles --between 2024-01-01..2024-12-31 --dateField created
```

Profiles have no dates, so the command fails.

exit: 1

```expect contains stderr
profiles have no date fields
```

## Phase 3: use and which

### Without an active profile, which names the fallback

```sh
c8 which profile
```

```expect contains
(none — CAMUNDA_* env vars will be used)
```

### Use a profile

```sh
c8 use profile dev
```

```expect contains
Now using profile: dev
```

### Which names the active profile

```sh
c8 which profile
```

```expect exact
dev
```

### Commands use the active profile's cluster

```sh
c8 list pi --dry-run
```

```expect json
{"dryRun": true, "method": "POST", "url": "http://dev.example.com:8080/v2/process-instances/search"}
```

### Switch to the OAuth profile

```sh
c8 use profile prod
```

```expect contains
Now using profile: prod
```

### The request goes to the OAuth profile's cluster with its tenant

```sh
c8 list pi --dry-run
```

```expect json
{"url": "https://prod.example.com/v2/process-instances/search", "body": {"filter": {"tenantId": "prod-tenant"}}}
```

### --exactBaseUrl keeps the base URL as given

```sh
c8 list pi --profile gateway --dry-run
```

```expect json
{"url": "https://gateway.example.com/camunda-api/process-instances/search"}
```

### --profile overrides the active profile for one command

```sh
c8 list pi --profile staging --dry-run
```

```expect json
{"url": "http://staging.example.com:8080/v2/process-instances/search", "body": {"filter": {"tenantId": "staging-tenant"}}}
```

### The active profile is unchanged by --profile

```sh
c8 which profile
```

```expect exact
prod
```

### Using an unknown profile fails

```sh
c8 use profile nope
```

exit: 1

```expect contains stderr
Profile 'nope' not found
```

### Using a profile needs a name

```sh
c8 use profile
```

exit: 1

```expect contains stderr
Profile name required. Usage: c8 use profile <name>
```

### --profile with an unknown profile fails

```sh
c8 list pi --profile nope --dry-run
```

exit: 1

```expect contains stderr
Profile 'nope' not found
```

### Clear the active profile

```sh
c8 use profile --none
```

```expect contains
Session profile cleared
```

### Which shows no active profile again

```sh
c8 which profile
```

```expect contains
(none — CAMUNDA_* env vars will be used)
```

## Phase 4: remove profiles

### Remove a profile

```sh
c8 remove profile dev
```

```expect contains
Profile 'dev' removed
```

### It is no longer listed

```sh
c8 list profiles
```

```expect not-contains
dev.example.com
```

### Removing it again fails

```sh
c8 rm profile dev
```

exit: 1

```expect contains stderr
Profile 'dev' not found
```

### Removing the active profile clears the session

```sh
c8 use profile staging
```

```expect contains
Now using profile: staging
```

### Remove the active profile

```sh
c8 remove profile staging
```

```expect contains
Profile 'staging' removed
```

### No profile is active afterwards

```sh
c8 which profile
```

```expect contains
(none — CAMUNDA_* env vars will be used)
```

### Removing without a name outside a terminal fails

```sh
c8 remove profile
```

exit: 1

```expect contains stderr
Profile name required. Usage: c8 remove profile <name>
```

### Remove the prod profile

```sh
c8 remove profile prod
```

```expect contains
Profile 'prod' removed
```

### Remove the gateway profile

```sh
c8 remove profile gateway
```

```expect contains
Profile 'gateway' removed
```

### Remove the envprofile profile

```sh
c8 remove profile envprofile
```

```expect contains
Profile 'envprofile' removed
```

### Remove the local profile

```sh
c8 remove profile local
```

```expect contains
Profile 'local' removed
```

### Remove the credential profiles

```sh
c8 remove profile credsprofile
```

```expect contains
Profile 'credsprofile' removed
```

### Remove the JSON credential profile

```sh
c8 remove profile credsjson
```

```expect contains
Profile 'credsjson' removed
```
### With no profiles, list hints at the add profile command

`C8CTL_MODELER_DIR` points at a directory without Modeler connections, so
none are listed.

```sh
C8CTL_MODELER_DIR=session/no-modeler c8 list profiles
```

```expect contains
c8ctl add profile <name> --baseUrl <cluster-url>
```

```expect not-contains
profiles add
```

### manual: remove profile --none clears the active profile

```sh
c8 remove profile --none
```

With `prod` active (`c8 use profile prod`), `remove profile --none` clears the active profile (its flag help says "Clear
active profile"), like `c8 use profile --none`, printing `Session profile
cleared`, and `which profile` shows no active profile. No profile is removed.

### manual: Remove a profile interactively

```sh
c8 remove profile
```

In a terminal, a picker lists the c8ctl profiles (not the Modeler ones).
Pick one: a prompt asks `Remove profile '<name>'?`. Answer yes: the profile is
removed. Run again and answer no: `Cancelled` is printed and the profile stays.
With `--yes`, the picked profile is removed without the confirmation prompt.
