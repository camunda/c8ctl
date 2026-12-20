# {{PLUGIN_NAME}}

A c8ctl plugin.

## Development

1. Install dependencies:
```bash
npm install
```

2. Type-check the plugin (checks every SDK call against the `@camunda8/cli` this plugin was scaffolded with):
```bash
npm run typecheck
```

3. Load the plugin for testing:
```bash
c8ctl load plugin --from file://${PWD}
```

4. Test the plugin command:
```bash
c8ctl hello
```

## Plugin Structure

- `c8ctl-plugin.js` - Plugin source code (JavaScript, `// @ts-check`)
- `tsconfig.json` - Type-check settings (`checkJs`, no output)
- `package.json` - Package metadata with c8ctl keywords

## Type-checking

`c8ctl.createClient()` returns the SDK client that the running c8ctl ships. Type-check against `@camunda8/cli`, never against a separately pinned `@camunda8/orchestration-cluster-api`. When you raise the `@camunda8/cli` devDependency, raise `engines.c8ctl` with it and run `npm run typecheck` again.

## Publishing

Before publishing, ensure:
- The plugin type-checks (`npm run typecheck`)
- The package.json has correct metadata
- Keywords include 'c8ctl' or 'c8ctl-plugin'

Then publish to npm:
```bash
npm publish
```

Users can install your plugin with:
```bash
c8ctl load plugin {{PLUGIN_NAME}}
```
