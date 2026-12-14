---
fixtures: simple-service-task.bpmn, element-templates/rest-v10.json, element-templates/rest-v12.json, scenario-values/rest-values.json
---

# c8 element-template

`c8 element-template` applies, edits and migrates Camunda element templates
on BPMN elements, shows template metadata and properties, prints the raw
template JSON, and searches and syncs the out-of-the-box (OOTB) template
catalogue.

Prerequisites: none. The steps use local template files (`rest-v10.json`,
`rest-v12.json`: the synthetic template `io.example.rest`) and
`simple-service-task.bpmn` with the tasks `Activity_0mon05l` and
`Activity_02vxl06`. Syncing the OOTB catalogue downloads it and is manual.

## Phase 1: inspect a template

### Metadata

```sh
c8 element-template info element-templates/rest-v12.json
```

```expect contains
ID           io.example.rest
```

```expect contains
Version      12
```

### Properties of one group

```sh
c8 element-template get-properties element-templates/rest-v12.json --group request
```

```expect contains
Request (request)
```

```expect contains
[choices: GET, POST, PUT, PATCH, DELETE]
```

### Detail card of one property

```sh
c8 element-template get-properties element-templates/rest-v12.json --detailed url
```

```expect contains
Showing 1 of 7 properties.
```

```expect contains
Binding      zeebe:input
```

### Raw template JSON without the icon

```sh
c8 element-template get element-templates/rest-v12.json --no-icon
```

```expect json
{"id": "io.example.rest", "version": 12}
```

## Phase 2: apply, edit, update

### Apply prints the changed diagram

```sh
c8 element-template apply element-templates/rest-v12.json Activity_0mon05l simple-service-task.bpmn --set url=https://api.example.com
```

```expect contains
zeebe:modelerTemplate="io.example.rest" zeebe:modelerTemplateVersion="12"
```

```expect contains
<zeebe:input source="https://api.example.com" target="url" />
```

### Apply with a values file, in place

```sh
c8 element-template apply element-templates/rest-v12.json Activity_0mon05l simple-service-task.bpmn --values-file scenario-values/rest-values.json --in-place
```

```expect contains
Updated simple-service-task.bpmn
```

### The values file's URL is on the task

```sh
c8 bpmn format simple-service-task.bpmn
```

```expect contains
<zeebe:input source="https://values.example.com" target="url" />
```

### Edit one property of the templated element

```sh
c8 element-template edit Activity_0mon05l simple-service-task.bpmn --template element-templates/rest-v12.json --set url=https://other.example.com -i
```

```expect contains
Updated simple-service-task.bpmn
```

### The edited URL replaced the values file's

```sh
c8 bpmn format simple-service-task.bpmn
```

```expect contains
<zeebe:input source="https://other.example.com" target="url" />
```

```expect not-contains
https://values.example.com
```

### Apply an older version to the second task

```sh
c8 element-template apply element-templates/rest-v10.json Activity_02vxl06 simple-service-task.bpmn -i
```

```expect contains
Updated simple-service-task.bpmn
```

### Preview the update to version 12

```sh
c8 element-template update io.example.rest Activity_02vxl06 simple-service-task.bpmn --to element-templates/rest-v12.json --dry-run
```

```expect contains
io.example.rest@10 → io.example.rest@12
```

```expect contains
Dry run: nothing was written.
```

### Update it in place

```sh
c8 element-template update io.example.rest Activity_02vxl06 simple-service-task.bpmn --to element-templates/rest-v12.json -i
```

```expect contains
1 element updated.
```

## Phase 3: error handling

### An unknown group id

```sh
c8 element-template get-properties element-templates/rest-v12.json --group endpoint
```

exit: 1

```expect contains stderr
Unknown group id "endpoint". Use the template's group id (not its label).
```

### An element that is not in the diagram

```sh
c8 element-template apply element-templates/rest-v12.json Nope simple-service-task.bpmn
```

exit: 1

```expect contains stderr
Element "Nope" not found in the BPMN diagram
```

### A template file that does not exist

```sh
c8 element-template apply missing.json Activity_0mon05l simple-service-task.bpmn
```

exit: 1

```expect contains stderr
File not found: missing.json
```

### Search without the OOTB cache

The scenario's data dir is empty, so the catalogue has not been synced.

```sh
c8 element-template search http --limit 2
```

exit: 1

```expect contains stderr
Element template cache not found. Run 'c8ctl element-template sync' to download it first.
```

### An unknown subcommand

```sh
c8 element-template bogus
```

exit: 1

```expect contains stderr
Unknown subcommand 'bogus'. Available: search, info, get-properties, apply, edit, update, get, sync
```

## Phase 4: the OOTB catalogue

### manual: Sync the catalogue

```sh
c8 element-template sync --prune
```

The OOTB templates are downloaded into the cache; entries no longer in a
release are dropped.

### manual: Search it

```sh
c8 element-template search "AWS" --limit 5 --engine-version 8.8.0
```

At most five AWS templates compatible with Camunda 8.8.0 are listed.

### manual: Apply an OOTB template by id

```sh
c8 element-template apply io.camunda.connectors.HttpJson.v2 Activity_0mon05l simple-service-task.bpmn --set method=POST --set url=https://api.example.com
```

The latest REST connector version compatible with the diagram's engine is
applied.
