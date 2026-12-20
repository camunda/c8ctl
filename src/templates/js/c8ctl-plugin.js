// @ts-check
/**
 * {{PLUGIN_NAME}} - A c8ctl plugin
 *
 * `npm run typecheck` checks this file against the types of the
 * `@camunda8/cli` it was scaffolded with, including the SDK client that
 * `c8ctl.createClient()` returns.
 */

// The c8ctl runtime is always populated by the host before plugin code runs
const c8ctl = /** @type {import('@camunda8/cli/runtime').C8ctlPluginRuntime} */ (
  globalThis.c8ctl
);

// Optional metadata for help text
export const metadata = {
  name: '{{PLUGIN_NAME}}',
  description: 'A c8ctl plugin',
  commands: {
    hello: {
      description: 'Say hello from the plugin',
    },
  },
};

// Required commands export
export const commands = {
  /** @param {string[]} args */
  hello: async (args) => {
    const logger = c8ctl.getLogger();
    const tenantId = c8ctl.resolveTenantId();
    console.log('Hello from {{PLUGIN_NAME}}!');
    console.log('c8ctl version:', c8ctl.version);
    console.log('Node version:', c8ctl.nodeVersion);
    console.log('Platform:', c8ctl.platform, c8ctl.arch);
    console.log('Tenant:', tenantId);

    if (args.length > 0) {
      console.log('Arguments:', args.join(', '));
    }

    // Example: Access c8ctl runtime
    console.log('Current directory:', c8ctl.cwd);
    console.log('Output mode:', c8ctl.outputMode);

    if (c8ctl.activeProfile) {
      console.log('Active profile:', c8ctl.activeProfile);
    }

    logger.info('Plugin logger is ready');

    // Example: create SDK client from current profile/session config
    const client = c8ctl.createClient();
    console.log('Client available:', typeof client === 'object');
  },
};
