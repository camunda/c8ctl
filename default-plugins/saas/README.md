# c8ctl-plugin-saas (prototype)

Log in to Camunda SaaS as **yourself** (not an API client) and use that login
for read-only calls. Demo for [camunda/c8ctl#738](https://github.com/camunda/c8ctl/issues/738).

## Usage

```bash
export C8CTL_SAAS_CLIENT_ID=<Auth0 native app client id>   # until ids are built in

c8ctl saas login [--stage prod|int|dev] [--no-browser]  # device code, opens the browser
c8ctl saas status                                       # login state of all stages
c8ctl saas token [--stage …]                            # valid access token, for scripts
c8ctl saas orgs [--stage …]                             # your organisations, default marked
c8ctl saas clusters [--org <id>] [--stage …]            # clusters of an org
c8ctl saas hub [--org <id>] [--stage …]                 # Hub projects of an org (internal API)
c8ctl saas <resource> <verb> [args] [--input …]         # any Hub Public API v2 operation, see below
c8ctl saas logout [--stage …]
```

`--stage` defaults to `prod`. Without `--org`, the first organisation of your
login (token claim `https://camunda.com/orgs`) is used.

## Tokens

Stored per stage in `<c8ctl data dir>/saas/<stage>.json` (mode 0600) and
refreshed automatically. A lock file serialises refreshes, so parallel c8ctl
calls do not trip Auth0's refresh-token reuse detection.

## Hub Public API v2 with your login

Every operation of Hub's documented Public API (`/api/v2`) is a command, generated
from the SDK [`@camunda8/hub-api`](https://github.com/camunda/camunda-hub-api-js):

- **Names** come from the SDK's `specMetadata` `cli` naming (the bundler's
  convention, refined by `x-cli` in the Hub spec): `saas info get`,
  `saas projects search`, `saas project get <projectKey>`,
  `saas file delete-permanently <fileKey>`. `c8ctl saas --help` lists them.
- **Arguments:** the path parameters in `cli.positional` are positional. Everything
  else (query parameters, body fields) goes in `--input '<json>'` or
  `--input @file.json`, in the SDK's flattened input shape.
- **`--dry-run`** prints the request (`{ dryRun, command, method, url, body }`, as
  the cluster commands do) from the SDK's operation map, built from the same
  input the real call sends. It needs no login.
- **Completeness:** a test fails if an SDK operation has no command, and a guard
  test checks for every operation that the dry run equals the request the SDK
  sends to a capturing server.

```bash
c8ctl saas projects search --input '{"filter":{"workspaceKey":"<key>"}}'
c8ctl saas project update <projectKey> --input '{"name":"New name"}' --dry-run
```

Calls use the SDK's auth strategy `NONE` and a `fetch` that adds your login
token. No API client or secret is involved. `C8CTL_SAAS_HUB_URL` points them at
another Hub (e.g. `http://localhost:8081`).

Hub accepts user tokens there only once
[camunda/camunda-hub#31696](https://github.com/camunda/camunda-hub/issues/31696)
lands, controller by controller. Until then these commands fail with a 401 (or
403 for an endpoint not migrated yet) and say so.

## Prototype caveats

- `clusters` calls Console's own `/api`, `hub` calls Hub's `/api/internal`.
  Neither is a documented API and neither has a contract: a Console or Hub
  release can break these commands.
- The public Administration API only accepts API-client tokens, so it can't
  be used with a user login.
