# Runtime commands: requests and input errors

The commands that act on a running process (jobs, user tasks, incidents,
variables, messages) each send one request. This scenario checks, with
`--dry-run`, the request each command and flag produces, and the errors users
hit for missing or invalid arguments: a `✗` message on stderr and exit code 1,
before anything is sent. It needs no cluster.

## Requests

### activate jobs sends the type and the activation options

`--fetchVariable` takes a comma-separated list; `--customHeaders` only adds a
column to the output, so it is not part of the request.

```sh
c8 activate jobs scenario-runtime-job --maxJobsToActivate 5 --timeout 60000 --worker scenario-worker --fetchVariable orderId,amount --customHeaders --dry-run
```

```expect json
{"dryRun": true, "command": "activate jobs", "method": "POST", "url": "http://test-cluster/v2/jobs/activation", "body": {"type": "scenario-runtime-job", "tenantIds": ["<default>"], "maxJobsToActivate": 5, "timeout": 60000, "worker": "scenario-worker", "fetchVariable": ["orderId", "amount"]}}
```

### complete job sends its variables

```sh
c8 complete job 2251799813685260 --variables '{"approved":true}' --dry-run
```

```expect json
{"command": "complete job", "method": "POST", "url": "http://test-cluster/v2/jobs/2251799813685260/completion", "body": {"variables": {"approved": true}}}
```

### fail job sends the retries and the error message

```sh
c8 fail job 2251799813685260 --retries 2 --errorMessage "payment service down" --dry-run
```

```expect json
{"command": "fail job", "method": "POST", "url": "http://test-cluster/v2/jobs/2251799813685260/failure", "body": {"retries": 2, "errorMessage": "payment service down"}}
```

### update job sends a changeset

```sh
c8 update job 2251799813685260 --retries 3 --timeout 60000 --operationReference 42 --dry-run
```

```expect json
{"command": "update job", "method": "PATCH", "url": "http://test-cluster/v2/jobs/2251799813685260", "body": {"changeset": {"retries": 3, "timeout": 60000}, "operationReference": 42}}
```

### complete user-task sends its variables

```sh
c8 complete ut 2251799813685270 --variables '{"approved":true}' --dry-run
```

```expect json
{"command": "complete user-task", "method": "POST", "url": "http://test-cluster/v2/user-tasks/2251799813685270/completion", "body": {"variables": {"approved": true}}}
```

### get incident

```sh
c8 get inc 2251799813685280 --dry-run
```

```expect json
{"command": "get incident", "method": "GET", "url": "http://test-cluster/v2/incidents/2251799813685280"}
```

### resolve incident

```sh
c8 resolve incident 2251799813685280 --dry-run
```

```expect json
{"command": "resolve incident", "method": "POST", "url": "http://test-cluster/v2/incidents/2251799813685280/resolution"}
```

### set variable sends the variables and the local flag

```sh
c8 set variable 2251799813685290 --variables '{"orderId":"A-1"}' --local --dry-run
```

```expect json
{"command": "set variable", "method": "PUT", "url": "http://test-cluster/v2/element-instances/2251799813685290/variables", "body": {"variables": {"orderId": "A-1"}, "local": true}}
```

### publish message sends the correlation key, variables and time to live

```sh
c8 publish message scenario-runtime-payment --correlationKey order-1 --variables '{"paid":true}' --timeToLive 60000 --dry-run
```

```expect json
{"command": "publish message", "method": "POST", "url": "http://test-cluster/v2/messages/publication", "body": {"name": "scenario-runtime-payment", "tenantId": "<default>", "correlationKey": "order-1", "variables": {"paid": true}, "timeToLive": 60000}}
```

### correlate message sends the correlation key and variables

```sh
c8 correlate message scenario-runtime-payment --correlationKey order-1 --variables '{"paid":true}' --dry-run
```

```expect json
{"command": "correlate message", "method": "POST", "url": "http://test-cluster/v2/messages/correlation", "body": {"name": "scenario-runtime-payment", "tenantId": "<default>", "correlationKey": "order-1", "variables": {"paid": true}}}
```

## Missing arguments

### activate jobs needs a job type

```sh
c8 activate jobs
```

exit: 1

```expect contains stderr
✗ Job type required. Usage: c8 activate jobs <type>
```

### complete job needs a key

```sh
c8 complete job
```

exit: 1

```expect contains stderr
✗ Job key required. Usage: c8 complete job <key>
```

### complete job reports the error as JSON with --json

```sh
c8 complete job --json
```

exit: 1

```expect json stderr
{"status": "error", "message": "Job key required. Usage: c8 complete job <key>"}
```

### fail job needs a key

```sh
c8 fail job
```

exit: 1

```expect contains stderr
✗ Job key required. Usage: c8 fail job <key>
```

### update job needs something to change

```sh
c8 update job 2251799813685260 --dry-run
```

exit: 1

```expect contains stderr
At least one of --retries or --timeout must be provided
```

### complete user-task needs a key

```sh
c8 complete user-task
```

exit: 1

```expect contains stderr
✗ User task key required. Usage: c8 complete user-task <key>
```

### get incident needs a key

```sh
c8 get incident
```

exit: 1

```expect contains stderr
✗ Incident key required. Usage: c8 get incident <key>
```

### resolve incident needs a key

```sh
c8 resolve inc
```

exit: 1

```expect contains stderr
✗ Incident key required. Usage: c8 resolve incident <key>
```

### set variable needs --variables

```sh
c8 set variable 2251799813685290
```

exit: 1

```expect contains stderr
✗ --variables is required
```

### publish message needs a name

```sh
c8 publish message
```

exit: 1

```expect contains stderr
✗ Message name required. Usage: c8 publish message <name>
```

### correlate message needs a correlation key

```sh
c8 correlate message scenario-runtime-payment
```

exit: 1

```expect contains stderr
✗ --correlationKey is required
```

## Invalid arguments

### activate jobs rejects a non-numeric job count

```sh
c8 activate jobs scenario-runtime-job --maxJobsToActivate many --dry-run
```

exit: 1

```expect contains stderr
--maxJobsToActivate must be a positive integer
```

### fail job rejects non-numeric retries

```sh
c8 fail job 2251799813685260 --retries many --dry-run
```

exit: 1

```expect contains stderr
--retries must be a non-negative integer
```

### publish message rejects a non-numeric time to live

```sh
c8 publish message scenario-runtime-payment --timeToLive soon --dry-run
```

exit: 1

```expect contains stderr
--timeToLive must be a non-negative integer (milliseconds)
```

### complete job rejects variables that are not JSON

```sh
c8 complete job 2251799813685260 --variables notjson --dry-run
```

exit: 1

```expect contains stderr
✗ Failed to complete job
```

```expect contains stderr
Invalid JSON for variables
```

### complete job rejects variables that are not an object

```sh
c8 complete job 2251799813685260 --variables '[1]' --dry-run
```

exit: 1

```expect contains stderr
--variables must be a JSON object (not an array)
```

### set variable rejects variables that are not JSON

```sh
c8 set variable 2251799813685290 --variables '{"orderId":' --dry-run
```

exit: 1

```expect contains stderr
Invalid JSON for --variables
```

### a key that is not a number is rejected with a clear message

```sh
c8 complete job abc --dry-run
```

exit: 1

```expect contains stderr
Invalid job key 'abc': it must be a number
```

```expect not-contains stderr
Unexpected error
```

## Unknown outcomes

### manual: a create whose answer is lost reports outcome-unknown

Put a proxy in front of the cluster that forwards `POST /v2/deployments` but
closes the connection before the response reaches c8ctl, then deploy through it:

```sh
c8 deploy simple.bpmn
```

Run it again with `--json`. Both exit with code 1. The text output says the request may have been applied
and to check the deployed definitions (`c8ctl search pd …`) before deploying
again; the JSON error has `"code": "outcome-unknown"`. Repeat with `c8 run`,
`c8 create pi` and `c8 publish msg`: each names its own check, and `publish msg`
warns that publishing again may deliver the message twice.
