# c8ctl default LLM plugin

`c8ctl llm configure` signs in to the local LLM key service and stores its API key,
API endpoint, and default model as local connector secrets. The API key is sent
to `c8ctl cluster secrets set` through stdin and is never printed.

The service defaults to `http://localhost:4444`. Start the service before
running setup, or choose another origin with `--service-url` or
`C8CTL_LLM_KEY_SERVICE_URL`. HTTP is accepted only for loopback hosts; use HTTPS
for a remote service. The command checks that the service is reachable before
opening sign-in and exits with setup guidance if it is unavailable. It prints a
login URL when it cannot open a browser and waits up to 300 seconds by default
(`--timeout` accepts 1–3600 seconds).

`--dry-run` previews the service and secret names without contacting the service
or changing the local cluster. A successful rerun replaces the existing values.
