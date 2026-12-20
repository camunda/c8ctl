// @ts-check
/**
 * Packed-surface fixture (#1587): the same wrong call from a `// @ts-check`
 * JavaScript plugin. It must FAIL with TS2554.
 */

const c8ctl =
	/** @type {import('@camunda8/cli/runtime').C8ctlPluginRuntime} */ (
		globalThis.c8ctl
	);

/** @param {Parameters<ReturnType<typeof c8ctl.createClient>['getResourceContentBinary']>[0]['resourceKey']} resourceKey */
export async function fetchContent(resourceKey) {
	const client = c8ctl.createClient();
	return client.getResourceContentBinary({ resourceKey });
}
