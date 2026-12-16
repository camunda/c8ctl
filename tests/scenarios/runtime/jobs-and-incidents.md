---
cluster: true
fixtures: runtime
---

# Jobs and incidents

A job worker's life cycle from the command line: activate a job, change its
timeout, fail it until it raises an incident, look the incident up, give the
job a retry, resolve the incident, and complete the job so the process
finishes.

Prerequisites: a disposable cluster. `runtime/runtime-job.bpmn` (process
`scenario-runtime-job`) has one service task of type `scenario-runtime-job`
with the custom header `region=eu`. Searches are eventually consistent, so the
steps that read them retry.

The integration matrix runs this file on Camunda 8.8, 8.9 and 8.10
(https://github.com/camunda/c8ctl/issues/1290).

## Start an instance and activate its job

### Run starts an instance

```sh
c8 run runtime/runtime-job.bpmn --variables '{"orderId":"A-1","amount":250}'
```

capture: piKey = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### Activate the job with its headers and one variable

`--fetchVariable` limits the variables sent to the worker; `--customHeaders`
adds the task headers to the output.

```sh
c8 activate jobs scenario-runtime-job --maxJobsToActivate 1 --timeout 300000 --worker scenario-worker --fetchVariable orderId --customHeaders --json
```

retry: 60s
capture: jobKey = json:0.Key

```expect json
[{"Type": "scenario-runtime-job", "Retries": 3, "Process Instance": "{{piKey}}", "Custom Headers": {"region": "eu"}, "Variables": {"orderId": "A-1"}}]
```

```expect not-contains
amount
```

### Search finds the job of the instance

```sh
c8 search jobs --processInstanceKey {{piKey}} --type scenario-runtime-job --json
```

retry: 60s

```expect json
[{"Key": "{{jobKey}}", "Type": "scenario-runtime-job", "Process Instance": "{{piKey}}"}]
```

### A case-insensitive type pattern finds the job

`--itype` is applied by c8ctl to the results, so this runs against real data.

```sh
c8 search jobs --processInstanceKey {{piKey}} --itype "SCENARIO-RUNTIME-*" --json
```

retry: 60s

```expect json
[{"Key": "{{jobKey}}", "Type": "scenario-runtime-job"}]
```

### A non-matching type pattern drops the job

```sh
c8 search jobs --processInstanceKey {{piKey}} --itype "NO-SUCH-TYPE*" --json
```

```expect not-contains
{{jobKey}}
```

### Extend the job's timeout

```sh
c8 update job {{jobKey}} --timeout 600000
```

```expect contains
✓ Job {{jobKey}} updated
```

## Fail the job into an incident

### Fail the job with no retries left

```sh
c8 fail job {{jobKey}} --retries 0 --errorMessage "payment service down"
```

```expect contains
✓ Job {{jobKey}} failed
```

### The instance has an incident

```sh
c8 list incident --processInstanceKey {{piKey}} --json
```

retry: 60s
capture: incidentKey = json:0.Key

```expect json
[{"Type": "JOB_NO_RETRIES", "Message": "payment service down", "State": "ACTIVE", "Process Instance": "{{piKey}}"}]
```

### Search finds the incident by its error type

```sh
c8 search incident --processInstanceKey {{piKey}} --errorType JOB_NO_RETRIES --state ACTIVE --json
```

retry: 60s

```expect json
[{"Key": "{{incidentKey}}", "Type": "JOB_NO_RETRIES"}]
```

### A case-insensitive error message pattern finds the incident

```sh
c8 search incident --processInstanceKey {{piKey}} --ierrorMessage "*SERVICE DOWN*" --iid "SCENARIO-RUNTIME-*" --json
```

retry: 60s

```expect json
[{"Key": "{{incidentKey}}", "Message": "payment service down"}]
```

### A non-matching error message pattern drops the incident

```sh
c8 search incident --processInstanceKey {{piKey}} --ierrorMessage "*NO SUCH ERROR*" --json
```

```expect not-contains
{{incidentKey}}
```

### Get the incident by its key

```sh
c8 get incident {{incidentKey}} --json
```

retry: 30s

```expect json
{"incidentKey": "{{incidentKey}}", "errorType": "JOB_NO_RETRIES", "errorMessage": "payment service down", "state": "ACTIVE", "processInstanceKey": "{{piKey}}", "jobKey": "{{jobKey}}"}
```

### The failed job shows up in the job list

```sh
c8 list jobs --type scenario-runtime-job --state FAILED --json
```

retry: 60s

```expect json
[{"Key": "{{jobKey}}", "State": "FAILED", "Retries": 0}]
```

## Resolve the incident and finish the instance

### Give the job a retry

An incident caused by a job without retries comes back unless the job has
retries again.

```sh
c8 update job {{jobKey}} --retries 1
```

```expect contains
✓ Job {{jobKey}} updated
```

### Resolve the incident

```sh
c8 resolve incident {{incidentKey}}
```

```expect contains
✓ Incident {{incidentKey}} resolved
```

### The job can be activated again

```sh
c8 activate jobs scenario-runtime-job --maxJobsToActivate 1 --json
```

retry: 60s

```expect json
[{"Key": "{{jobKey}}", "Retries": 1, "Process Instance": "{{piKey}}"}]
```

### Complete the job with a variable, as JSON

```sh
c8 complete job {{jobKey}} --variables '{"approved":true}' --json
```

```expect json stderr
{"status": "success", "message": "Job {{jobKey}} completed"}
```

### The instance completes

```sh
c8 get pi {{piKey}} --json
```

retry: 60s

```expect json
{"processInstanceKey": "{{piKey}}", "state": "COMPLETED"}
```

### The incident is resolved

```sh
c8 search incident --processInstanceKey {{piKey}} --state RESOLVED --json
```

retry: 60s

```expect json
[{"Key": "{{incidentKey}}", "State": "RESOLVED"}]
```

## Errors

### A completed job cannot be completed again

```sh
c8 complete job {{jobKey}}
```

exit: 1

```expect contains stderr
✗ Failed to complete job
```

### A resolved incident cannot be resolved again

```sh
c8 resolve incident {{incidentKey}}
```

exit: 1

```expect contains stderr
✗ Failed to resolve incident
```

### Activating a type without jobs says so

```sh
c8 activate jobs scenario-runtime-no-such-type
```

```expect contains
No jobs of type 'scenario-runtime-no-such-type' available to activate
```
