// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching control characters is the point of this module.
/**
 * Make untrusted text (an extension's OpenAPI spec, a plugin's help) safe to
 * print to a terminal.
 *
 * Removes ANSI/VT escape sequences (CSI such as colours and cursor moves, OSC
 * such as window title or clipboard writes, DCS/SOS/PM/APC strings, and
 * two-byte ESC sequences), then every remaining C0 control character except
 * tab and newline, DEL, and C1 control characters (U+0080–U+009F). A carriage
 * return is dropped too, since it can overwrite the start of a line.
 */
export function sanitizeTerminalText(text: string): string {
	return (
		text
			// OSC, DCS, SOS, PM, APC strings: ESC ] / P / X / ^ / _ (or their C1
			// forms) up to BEL or ST (ESC \ or U+009C) on the same line. An
			// unterminated string loses only its introducer (removed below), so
			// one hostile value cannot swallow the text that follows it.
			.replace(
				/(?:\u001b[\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[^\n\u0007\u001b\u0090\u0098\u009c-\u009f]*(?:\u0007|\u001b\\|\u009c)/g,
				"",
			)
			// CSI: ESC [ (or U+009B), parameters, intermediates, final byte.
			.replace(
				/(?:\u001b\[|\u009b)[\u0030-\u003f]*[\u0020-\u002f]*[\u0040-\u007e]?/g,
				"",
			)
			// Other ESC sequences: ESC, intermediates, final byte.
			.replace(/\u001b[\u0020-\u002f]*[\u0030-\u007e]?/g, "")
			// Remaining C0 (except tab and newline), DEL and C1.
			.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
	);
}
