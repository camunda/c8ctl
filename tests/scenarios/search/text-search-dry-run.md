# Cross-resource search: requests

`c8 search <text>` searches several resources for one text when <text> is
not a search resource name or alias; `c8 search --text=<text>` does so for
any text, also one that equals a resource name. This scenario checks, with
`--dry-run`, which requests each form sends, so it needs no cluster.

A text that is not a key searches process instances by business ID and
variables by value (as a JSON string). A key (digits only) also searches
process instances, user tasks, incidents, jobs, process definitions and
element instances by key, and variables for the number. Every filter is an
exact match.

### A text searches process instances by business ID and variables by value

```sh
c8 search order-4711 --dry-run
```

```expect json
{"dryRun": true, "command": "search", "requests": [{"method": "POST", "url": "http://test-cluster/v2/process-instances/search", "body": {"filter": {"businessId": "order-4711", "tenantId": "<default>"}}}, {"method": "POST", "url": "http://test-cluster/v2/variables/search", "body": {"filter": {"value": "\"order-4711\"", "tenantId": "<default>"}}}]}
```

### A key also searches every resource by key

```sh
c8 search 2251799813685249 --limit 5 --dry-run
```

```expect json
{"command": "search", "requests": [{"url": "http://test-cluster/v2/process-instances/search", "body": {"filter": {"businessId": "2251799813685249"}}}, {"url": "http://test-cluster/v2/process-instances/search", "body": {"filter": {"processInstanceKey": "2251799813685249"}}}, {"url": "http://test-cluster/v2/variables/search", "body": {"filter": {"value": {"$in": ["\"2251799813685249\"", "2251799813685249"]}}}}, {"url": "http://test-cluster/v2/user-tasks/search", "body": {"filter": {"userTaskKey": "2251799813685249"}}}, {"url": "http://test-cluster/v2/incidents/search", "body": {"filter": {"incidentKey": "2251799813685249"}}}, {"url": "http://test-cluster/v2/jobs/search", "body": {"filter": {"jobKey": "2251799813685249"}}}, {"url": "http://test-cluster/v2/process-definitions/search", "body": {"filter": {"processDefinitionKey": "2251799813685249"}}}, {"url": "http://test-cluster/v2/element-instances/search", "body": {"filter": {"elementInstanceKey": "2251799813685249"}}}]}
```

### --text searches for a text that equals a resource name

```sh
c8 search --text pi --dry-run
```

```expect json
{"command": "search", "requests": [{"body": {"filter": {"businessId": "pi"}}}, {"body": {"filter": {"value": "\"pi\""}}}]}
```

### A resource name still selects that resource's search

```sh
c8 search vars --name orderId --dry-run
```

```expect json
{"command": "search variables", "body": {"filter": {"name": "orderId"}}}
```

### Several words are one quoted text

```sh
c8 search order 4711
```

exit: 1

```expect contains stderr
Quote a text with spaces: c8ctl search 'order 4711'
```

### The text is given once

```sh
c8 search order-4711 --text order-4712
```

exit: 1

```expect contains stderr
Give the search text once
```
