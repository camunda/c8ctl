/**
 * Packed-surface fixture (#1587): a correct SDK call through the plugin
 * runtime. `scripts/check-plugin-types.ts` type-checks it against the packed
 * `@camunda8/cli`; it must compile.
 */
import type { C8ctlPluginRuntime } from "@camunda8/cli/runtime";

type Client = ReturnType<C8ctlPluginRuntime["createClient"]>;
type ResourceKey = Parameters<
	Client["getResourceContentBinary"]
>[0]["resourceKey"];

export async function fetchContent(
	c8ctl: C8ctlPluginRuntime,
	resourceKey: ResourceKey,
) {
	const client = c8ctl.createClient();
	return client.getResourceContentBinary(
		{ resourceKey },
		{ consistency: { waitUpToMs: 0 } },
	);
}
