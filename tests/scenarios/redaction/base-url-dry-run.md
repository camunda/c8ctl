---
env: CAMUNDA_BASE_URL=http://user:CANARYpw@test-cluster/v2?token=CANARYqs#CANARYfrag
env: CAMUNDA_AUTH_STRATEGY=NONE
---

# Credentials in the base URL stay out of request previews

A `--dry-run` preview prints the request URL. The base URL's password, secret
query parameters and fragment must not appear in it, in text or JSON output.
No cluster is needed.

### create pi --dry-run masks the base URL's credentials

```sh
c8 create pi --id p --dry-run
```

```expect not-contains
CANARY
```

### create pi --dry-run --json masks them too

```sh
c8 create pi --id p --dry-run --json
```

```expect not-contains
CANARY
```

### open --dry-run masks them in its error

```sh
c8 open operate --dry-run
```

exit: 1

```expect not-contains stderr
CANARY
```
