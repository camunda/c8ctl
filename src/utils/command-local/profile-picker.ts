/**
 * The description `use profile`'s picker shows for a profile: its base URL
 * with control sequences stripped and credentials, query and fragment
 * redacted by the core `redactUrl` (the form `list profiles` and the
 * `remove profile` picker use).
 */

import { redactUrl } from "../../core/index.ts";

export function profilePickerDescription(
	baseUrl: string | undefined,
	isModeler: boolean,
): string {
	return `${baseUrl ? redactUrl(baseUrl) : "(no URL)"}${isModeler ? " (Modeler)" : ""}`;
}
