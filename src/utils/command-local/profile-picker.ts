/**
 * The description `use profile`'s picker shows for a profile: its base URL
 * as the core `displayRequestUrl` shows it (scheme, host and path only).
 */

import { displayRequestUrl } from "../../core/index.ts";

export function profilePickerDescription(
	baseUrl: string | undefined,
	isModeler: boolean,
): string {
	return `${baseUrl ? displayRequestUrl(baseUrl) : "(no URL)"}${isModeler ? " (Modeler)" : ""}`;
}
