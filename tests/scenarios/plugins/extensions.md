---
fixtures: extensions
profile: -x http://flag.example.com:8080/v2
---

# Runtime extensions: add, list, update, remove

`c8 extension add <name> --spec <spec>` turns an OpenAPI spec into a command
namespace, `c8 <name> <resource> <verb>`. This scenario adds the `billing`
fixture spec from a file, previews one of its requests with `--dry-run`, lists,
checks, updates and removes it, and checks the errors users hit.

Prerequisites: none (no cluster, no network). The spec is a local file and the
extension's requests are only previewed. Specs from a URL or from the
profile's host are `manual:` steps.

## Phase 1: nothing installed

### list with no extensions

```sh
c8 extension list
```

```expect contains
No extensions installed. Add one with 'c8ctl extension add <name> --spec <url|file>'
```

### list --json with no extensions

```sh
c8 extension list --json
```

```expect exact
[]
```

### update --all with no extensions

```sh
c8 extension update --all
```

```expect contains
No extensions installed
```

## Phase 2: add

### add without --spec fails

```sh
c8 extension add billing
```

exit: 1

```expect contains stderr
--spec is required
```

### add with a spec that does not exist fails

```sh
c8 extension add billing --spec ./missing.yaml
```

exit: 1

```expect contains stderr
--spec ./missing.yaml is neither an http(s) URL, an existing file, nor a root-relative path (/…) on the profile's host.
```

### add with an invalid name fails

```sh
c8 extension add Bad_Name --spec ./extensions/billing.yaml
```

exit: 1

```expect contains stderr
Invalid extension name 'Bad_Name': use lowercase letters, digits and '-', starting with a letter (at most 32 characters).
```

### add with the name of a c8ctl command fails

```sh
c8 extension add deploy --spec ./extensions/billing.yaml
```

exit: 1

```expect contains stderr
Extension name 'deploy' is taken by a c8ctl command; choose another name.
```

### add from a file

```sh
c8 extension add billing --spec ./extensions/billing.yaml
```

```expect contains
Extension 'billing' added (4 commands). Run 'c8ctl billing --help' for the list
```

### The extension's commands are listed

```sh
c8 billing --help
```

```expect contains
invoice get      Get an invoice
```

```expect contains
invoices search  List invoices
```

```expect not-contains
Delete an invoice
```

### add the same name again fails

```sh
c8 extension add billing --spec ./extensions/billing.yaml
```

exit: 1

```expect contains stderr
Extension 'billing' is already installed. Run 'c8ctl extension update billing' to refresh it, or remove it first.
```

### add --force replaces it, with --base-url

`--base-url` overrides where requests go. (`--operator` is deprecated and
has no effect: operator operations are always cached.)

```sh
c8 extension add billing --spec ./extensions/billing.yaml --force --operator --base-url http://billing.example.com/api
```

```expect contains
Extension 'billing' added (4 commands).
```

### An extension command previews its request

```sh
c8 billing invoice get 42 --dry-run
```

```expect json
{"dryRun": true, "command": "billing invoice get", "method": "GET", "url": "http://billing.example.com/api/invoices/42"}
```

### An integer beyond the exact range is refused, however it is written

c8ctl does not round a number it cannot send exactly; nothing is sent.

```sh
c8 billing invoice create --amount 9007199254740993.0 --dry-run
```

exit: 1

```expect contains stderr
is outside the range c8ctl can send exactly
```

### The same integer in exponent form in --body is refused

```sh
c8 billing invoice create --body '{"amount":9007199254740993e0}' --dry-run
```

exit: 1

```expect contains stderr
is outside the range c8ctl can send exactly
```

### The largest exact integer is accepted

```sh
c8 billing invoice create --amount 9007199254740991 --dry-run
```

```expect contains
9007199254740991
```

### A union body field takes JSON or text, in usage and field list

```sh
c8 billing invoice create --help
```

```expect contains
[--reference <json|string>]
```

```expect contains
--reference <json|string>
```

### The JSON help shows the same union usage

```sh
c8 billing invoice create --help --json
```

```expect contains
[--reference <json|string>]
```

### The operator command is hidden without --operator

```sh
c8 billing --help
```

```expect not-contains
Delete an invoice
```

```expect contains
pass --operator to list and run them
```

### --operator lists the operator command

```sh
c8 billing --help --operator
```

```expect contains
Delete an invoice
```

### help <extension> --operator lists it too

```sh
c8 help billing --operator
```

```expect contains
Delete an invoice
```

### catalog --operator lists it too, marked

```sh
c8 catalog --namespace billing --resource invoice --operator
```

```expect contains
[operator]
```

### The operator command is refused without --operator

```sh
c8 billing invoice delete 42 --dry-run
```

exit: 1

```expect contains stderr
pass --operator to run it
```

## Phase 3: list and update

### list shows the extension

```sh
c8 extension list
```

```expect contains
billing | 4
```

```expect contains
http://billing.example.com/api
```

### list --json

```sh
c8 extension list --json
```

```expect json
[{"name": "billing", "source": "file", "baseUrl": "http://billing.example.com/api", "commands": 4}]
```

### list --check reports the spec as current

```sh
c8 extension list --check --json
```

```expect json
[{"name": "billing", "status": "current"}]
```

### update without a name or --all fails

```sh
c8 extension update
```

exit: 1

```expect contains stderr
Name an extension to update, or pass --all.
```

### update an unknown extension fails

```sh
c8 extension update payroll
```

exit: 1

```expect contains stderr
Extension 'payroll' is not installed. Run 'c8ctl extension list' to see installed extensions.
```

### update one extension

```sh
c8 extension update billing
```

```expect contains
Extension 'billing' is up to date
```

### update --all

```sh
c8 extension update --all --json
```

```expect json
[{"name": "billing", "updated": false}]
```

### manual: update picks up a changed spec

```sh
c8 extension add payments --spec ./payments.yaml
```

Add an extension from a spec file you can edit, then add an operation to the
file. `c8 extension list --check` reports `changed`,
`c8 extension update payments` reports the new command count, and
`c8 payments --help` lists the new command. With an invalid spec in the file,
`update` fails and keeps the old commands.

### manual: a spec from a URL or the profile's host

```sh
c8 extension add petstore --spec https://petstore3.swagger.io/api/v3/openapi.json
```

The extension is added with the spec's server as its API, and
`c8 petstore --help` lists its commands. With a profile whose cluster serves a
spec, `c8 extension add <name> --spec /<path> --profile <profile>` adds a
profile-relative extension whose requests go to that profile's host with its
credentials.

### manual: control sequences in server and spec errors are stripped

```sh
c8 extension add evil --spec ./evil.yaml
```

Serve the extension's API from a local server whose error responses (reason
phrase, `application/problem+json` detail, or plain body) contain terminal
control sequences such as OSC 52 (`ESC ]52;c;...BEL`) or OSC 0 (a window
title), and call one of its commands. The error printed to stderr shows the
readable text with the control sequences removed: the terminal title and
clipboard do not change. A spec file whose YAML quotes such a sequence on a
bad line fails `extension add` with a readable `invalid-spec` error, also with
`--verbose`.

## Phase 4: remove

### remove without a name fails

```sh
c8 extension remove
```

exit: 1

```expect contains stderr
Remove name required. Usage: c8 extension remove <name>
```

### remove an unknown extension fails

```sh
c8 extension remove payroll
```

exit: 1

```expect contains stderr
Extension 'payroll' is not installed.
```

### A flag-shaped profile gets its own endpoint with the inline form

```sh
c8 extension set-endpoint billing --profile=-x --base-url /flag
```

```expect contains
Profile '-x' now reaches extension 'billing' at /flag
```

### --profile followed by a flag-shaped value is a missing value

`-x` looks like a flag, so `--profile -x` names no profile: the request uses
the default profile and the extension's own API, as at plugin import time.

```sh
c8 billing invoice get 42 --dry-run --profile -x
```

```expect json
{"dryRun": true, "command": "billing invoice get", "method": "GET", "url": "http://billing.example.com/api/invoices/42"}
```

### --profile=-x selects the flag-shaped profile

```sh
c8 billing invoice get 42 --dry-run --profile=-x
```

```expect json
{"dryRun": true, "command": "billing invoice get", "method": "GET", "url": "http://flag.example.com:8080/flag/invoices/42"}
```

### remove the extension

```sh
c8 extension remove billing
```

```expect contains
Extension 'billing' removed
```

### Its commands are gone

```sh
c8 extension list
```

```expect contains
No extensions installed.
```

### An unknown extension subcommand fails

```sh
c8 extension rename billing
```

exit: 1

```expect contains stderr
Unknown command: extension rename
```

## Phase 5: recursive schemas and mixed JSON media keys

The `tree` fixture spec has a self-referencing schema (directly, through an
array's `oneOf` and behind an `allOf` wrapper with an ignored OpenAPI 3.0
`$ref` sibling) and a request body with a vendor `+json` key listed before
`application/json`. Its catalog stays bounded and its help renders.

### add a spec with recursive schemas

```sh
c8 extension add tree --spec ./extensions/tree.yaml
```

```expect contains
Extension 'tree' added (2 commands).
```

### Its commands are listed

```sh
c8 tree --help
```

```expect contains
node create  Create a node
```

```expect contains
node get     Get a node
```

### The recursive response renders in help

```sh
c8 tree node get --help
```

```expect contains
children  array<object>
```

```expect not-contains
ignored
```

### The application/json body is used, whatever the key order

```sh
c8 tree node create --help
```

```expect contains
--label <string> (required)
```

```expect not-contains
vendorOnly
```

### remove the tree extension

```sh
c8 extension remove tree
```

```expect contains
Extension 'tree' removed
```

## Phase 5b: a variadic last positional

The `batch` fixture marks its last `x-cli.positional` entry `issues...`: every
remaining argument goes into the `issues` array body field, and its
`--issues` flag is an alternative that wins on conflict.

### add the batch extension

```sh
c8 extension add batch --spec ./extensions/batch.yaml
```

```expect contains
Extension 'batch' added (1 commands).
```

### The remaining arguments are sent as an array

```sh
c8 batch start batch fast o/r#1 o/r#2 --dry-run
```

```expect json
{"dryRun": true, "method": "POST", "body": {"mode": "fast", "issues": ["o/r#1", "o/r#2"]}}
```

### The flag wins over the arguments

```sh
c8 batch start batch fast o/r#1 --issues '["o/r#9"]' --dry-run
```

```expect json
{"dryRun": true, "method": "POST", "body": {"mode": "fast", "issues": ["o/r#9"]}}
```

### No argument for the variadic positional is a usage error

```sh
c8 batch start batch fast
```

exit: 1

```expect contains stderr
Missing <issues>...
```

### Help shows the positional and its flag as alternatives

```sh
c8 batch start batch --help
```

```expect contains
<issues>... (required unless --issues is given)
```

```expect contains
[--issues <
```

### remove the batch extension

```sh
c8 extension remove batch
```

```expect contains
Extension 'batch' removed
```

## Phase 6: control characters in a spec's server URL

A spec's server URL is untrusted text. `extension list` and the `add` errors
strip terminal control sequences from it, while `--json` keeps the stored
value as it is. The fixtures put an OSC title sequence (`ESC ] 0 ; HIJACKED
BEL`) after the URL.

### add a spec whose server URL carries an escape sequence

```sh
c8 extension add esc --spec ./extensions/escape-server.yaml
```

```expect contains
Extension 'esc' added (1 commands).
```

### list shows the URL without the escape sequence

```sh
c8 extension list
```

```expect contains
http://127.0.0.1:47123/api
```

```expect not-contains
HIJACKED
```

### list --json shows the URL without the escape sequence

A dropped terminal sequence may itself carry a credential (an OSC 8
hyperlink target), so `--json` shows the sanitized value, not the stored one.

```sh
c8 extension list --json
```

```expect contains
http://127.0.0.1:47123/api
```

```expect not-contains
HIJACKED
```

### remove the esc extension

```sh
c8 extension remove esc
```

```expect contains
Extension 'esc' removed
```

### add with a non-http server URL fails without the escape sequence

```sh
c8 extension add escftp --spec ./extensions/escape-ftp-server.yaml
```

exit: 1

```expect contains stderr
ftp://example.com/p
```

```expect not-contains stderr
HIJACKED
```

## Phase 7: per-profile endpoints

A profile can reach an extension at its own endpoint, with its own
credentials (`extension set-endpoint`). Only the selected profile's entry
applies: a profile without one keeps the extension's own API, even when the
profile the extension was added with has an entry.

### add the dev profile

```sh
c8 add profile ext-dev --baseUrl http://dev.example.com:8080/v2 --username demo --password demo
```

```expect contains
Profile 'ext-dev' added
```

### add the prod profile

```sh
c8 add profile ext-prod --baseUrl http://prod.example.com:8080/v2 --username demo --password demo
```

```expect contains
Profile 'ext-prod' added
```

### add the extension with the dev profile

```sh
c8 extension add billing --spec ./extensions/billing.yaml --profile ext-dev --base-url http://billing.example.com/api
```

```expect contains
Extension 'billing' added (4 commands).
```

### set-endpoint with an absolute URL and OAuth credentials

```sh
c8 extension set-endpoint billing --profile ext-dev --base-url https://dev-billing.example.com/api --clientId dev-client --clientSecret dev-secret --audience billing-api --oAuthUrl https://auth.example.com/oauth/token --scope billing
```

```expect contains
Profile 'ext-dev' now reaches extension 'billing' at https://dev-billing.example.com/api with its own credentials
```

### The dev profile's requests go to its endpoint

```sh
c8 billing invoice get 42 --dry-run --profile ext-dev
```

```expect json
{"dryRun": true, "command": "billing invoice get", "method": "GET", "url": "https://dev-billing.example.com/api/invoices/42"}
```

### A profile without an entry keeps the extension's own API

```sh
c8 billing invoice get 42 --dry-run --profile ext-prod
```

```expect json
{"dryRun": true, "command": "billing invoice get", "method": "GET", "url": "http://billing.example.com/api/invoices/42"}
```

### set-endpoint with a root-relative path and basic credentials

```sh
c8 extension set-endpoint billing --profile ext-prod --base-url /billing --username billing --password secret --header "X-Tenant: prod"
```

```expect contains
Profile 'ext-prod' now reaches extension 'billing' at /billing with its own credentials
```

### The prod profile's requests go to its host

```sh
c8 billing invoice get 42 --dry-run --profile ext-prod
```

```expect json
{"dryRun": true, "command": "billing invoice get", "method": "GET", "url": "http://prod.example.com:8080/billing/invoices/42"}
```

### set-endpoint --no-auth keeps the default endpoint

```sh
c8 extension set-endpoint billing --profile ext-prod --no-auth
```

```expect contains
Profile 'ext-prod' now reaches extension 'billing' at its default endpoint with its own credentials
```

### list --all-profiles shows every profile's entry, without secrets

```sh
c8 extension list --all-profiles --profile ext-prod
```

```expect contains
ext-dev=https://dev-billing.example.com/api +auth
```

```expect not-contains
dev-secret
```

### unset-endpoint removes the entry

```sh
c8 extension unset-endpoint billing --profile ext-prod
```

```expect contains
Profile 'ext-prod' no longer has its own endpoint for extension 'billing'
```

### unset-endpoint without an entry

```sh
c8 extension unset-endpoint billing --profile ext-prod
```

```expect contains
Profile 'ext-prod' has no endpoint for extension 'billing'
```

### set-endpoint success redacts semicolon-delimited secrets

```sh
c8 extension set-endpoint billing --profile ext-prod --base-url "/api;token=sensitive"
```

```expect contains
Profile 'ext-prod' now reaches extension 'billing' at /api;token=***
```

```expect not-contains
sensitive
```

### unset the temporary endpoint

```sh
c8 extension unset-endpoint billing --profile ext-prod
```

```expect contains
Profile 'ext-prod' no longer has its own endpoint for extension 'billing'
```

### help and catalog mask credentials in the base URL

An extension's base URL can carry a password or a query token. Text help,
JSON help and the catalog show the same masked form as `extension list`.

```sh
c8 extension add vault --spec ./extensions/billing.yaml --base-url "http://qa:pw-scn-dummy@billing.example.com/api?access_token=tok-scn-dummy"
```

```expect contains
Extension 'vault' added
```

### text help shows the masked base URL

```sh
c8 vault --help
```

```expect contains
API: http://***@billing.example.com/api?access_token=***
```

```expect not-contains
pw-scn-dummy
```

```expect not-contains
tok-scn-dummy
```

### JSON help shows the masked base URL

```sh
c8 vault --help --json
```

```expect contains
billing.example.com/api?access_token=***
```

```expect not-contains
pw-scn-dummy
```

```expect not-contains
tok-scn-dummy
```

### the extension catalog shows the masked base URL

```sh
c8 vault catalog
```

```expect contains
billing.example.com/api?access_token=***
```

```expect not-contains
pw-scn-dummy
```

```expect not-contains
tok-scn-dummy
```

### remove the credential-bearing extension

```sh
c8 extension remove vault
```

```expect contains
Extension 'vault' removed
```

### remove the extension

```sh
c8 extension remove billing
```

```expect contains
Extension 'billing' removed
```
