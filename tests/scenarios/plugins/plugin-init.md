# Plugin scaffold: init plugin

`c8 init plugin <name>` creates a new TypeScript plugin project,
`c8ctl-plugin-<name>`, in the current directory from c8ctl's template. A name
that already starts with `c8ctl-plugin-` is not prefixed twice; without a name
the plugin is called `myplugin`.

Prerequisites: none (no cluster, no network). Building and loading the scaffold
needs npm and the network and is a `manual:` step.

## Phase 1: create

### init creates the scaffold

```sh
c8 init plugin my-plugin
```

```expect contains
Creating plugin: c8ctl-plugin-my-plugin...
```

```expect contains
Plugin scaffolding created successfully!
```

```expect contains
cd c8ctl-plugin-my-plugin
```

### The prefix is not added twice

```sh
c8 init plugin c8ctl-plugin-prefixed
```

```expect contains
cd c8ctl-plugin-prefixed
```

```expect not-contains
c8ctl-plugin-c8ctl-plugin-prefixed
```

### Without a name the plugin is called myplugin

```sh
c8 init plugin
```

```expect contains
cd c8ctl-plugin-myplugin
```

### A valid long package name is accepted

This 202-character package name is valid. Its generated directory name exceeds
214 characters, but the npm package-name limit applies only to the manifest name.

```sh
c8 init plugin aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
```

```expect contains
Plugin scaffolding created successfully!
```

### --js creates a type-checked JavaScript scaffold

```sh
c8 init plugin js-plugin --js
```

```expect contains
Plugin scaffolding created successfully!
```

```expect contains
npm run typecheck
```

## Phase 2: errors

### An existing directory is not overwritten

```sh
c8 init plugin my-plugin
```

exit: 1

```expect contains stderr
Directory "c8ctl-plugin-my-plugin" already exists.
```

```expect contains
Choose a different name or remove the existing directory
```

### The prefix alone is not a name

```sh
c8 init plugin c8ctl-plugin-
```

exit: 1

```expect contains stderr
Plugin name cannot be empty.
```

### A name that is not a valid npm package name is rejected

```sh
c8 init plugin "bad name"
```

exit: 1

```expect contains stderr
is not a valid npm package name
```

### A name with a path is rejected

```sh
c8 init plugin ../escaped
```

exit: 1

```expect contains stderr
is not a valid npm package name
```

### An upper-case name is rejected

```sh
c8 init plugin My_Plugin
```

exit: 1

```expect contains stderr
is not a valid npm package name
```

### A name with a leading underscore is rejected

The scaffold's `package.json` uses the name without the `c8ctl-plugin-`
prefix, so it must be a valid package name on its own: no leading `.` or `_`,
and not a reserved or Node.js built-in module name.

```sh
c8 init plugin _demo
```

exit: 1

```expect contains stderr
"_demo" is not a valid npm package name
```

### A reserved name is rejected

```sh
c8 init plugin node_modules
```

exit: 1

```expect contains stderr
"node_modules" is not a valid npm package name
```

## Phase 3: use the scaffold

### manual: the scaffold builds, loads and runs

```sh
c8 init plugin hello-world
```

Follow the printed next steps: `cd c8ctl-plugin-hello-world`, `npm install`,
`npm run build`, `c8 load plugin --from file://$PWD`. Then `c8 hello` prints the
template's greeting, `c8 help plugins` lists the `hello` command, and
`c8 unload plugin c8ctl-plugin-hello-world` removes it again.
