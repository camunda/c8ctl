---
cluster: true
fixtures: runtime
---

# Messages

`c8 correlate message` delivers a message to a waiting subscription at once,
and fails if there is none. `c8 publish message` buffers a message for
`--timeToLive` milliseconds, so it also reaches a subscription that opens
later. `c8 search message-subscription` shows the subscriptions a process
instance waits on.

Prerequisites: a disposable cluster. `runtime/runtime-message.bpmn` (process
`scenario-runtime-message`) waits for the message `scenario-runtime-payment`
with the correlation key `=orderId`, then waits on a user task. Searches are
eventually consistent, so the steps that read them retry.

The integration matrix runs this file on Camunda 8.8, 8.9 and 8.10
(https://github.com/camunda/c8ctl/issues/1290).

## Correlate to a waiting instance

### Run starts an instance that waits for the message

```sh
c8 run runtime/runtime-message.bpmn --variables '{"orderId":"scenario-order-a"}'
```

capture: piA = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### The instance has an open message subscription

```sh
c8 search message-subscription --processInstanceKey {{piA}} --messageName scenario-runtime-payment --json
```

retry: 60s

```expect json
[{"Message": "scenario-runtime-payment", "Correlation Key": "scenario-order-a", "State": "CREATED", "Element ID": "wait", "Process Instance": "{{piA}}"}]
```

### Correlate the message, as JSON

```sh
c8 correlate message scenario-runtime-payment --correlationKey scenario-order-a --variables '{"paid":true}' --json
```

retry: 30s

```expect json
{"processInstanceKey": "{{piA}}"}
```

### The message's variables reached the instance

```sh
c8 search variable --processInstanceKey {{piA}} --name paid --json
```

retry: 60s

```expect json
[{"Name": "paid", "Value": "true", "Process Instance": "{{piA}}"}]
```

### Correlating again fails: nothing waits any more

```sh
c8 correlate message scenario-runtime-payment --correlationKey scenario-order-a
```

exit: 1

```expect contains stderr
No matching subscription for message 'scenario-runtime-payment' with correlation key 'scenario-order-a'
```

```expect contains stderr
--timeToLive
```

## Publish a buffered message

### Publish before any instance waits for it

```sh
c8 publish message scenario-runtime-payment --correlationKey scenario-order-b --variables '{"paid":true}' --timeToLive 600000
```

```expect contains
✓ Message 'scenario-runtime-payment' published
```

### Start the instance that waits for it

```sh
c8 run runtime/runtime-message.bpmn --variables '{"orderId":"scenario-order-b"}'
```

capture: piB = regex:Process instance created \[Key: (\d+)\]

```expect contains
✓ Process instance created [Key: {{*}}]
```

### The buffered message reached the new instance

```sh
c8 search variable --processInstanceKey {{piB}} --name paid --json
```

retry: 60s

```expect json
[{"Name": "paid", "Value": "true", "Process Instance": "{{piB}}"}]
```

### The instance moved on to its user task

```sh
c8 list ut --state any --processInstanceKey {{piB}} --json
```

retry: 60s

```expect json
[{"Name": "Hold", "State": "CREATED"}]
```
