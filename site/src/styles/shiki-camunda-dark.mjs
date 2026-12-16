// Syntax theme for Markdown code blocks, limited to the Camunda v4.0 core palette and
// its tints. Every token color meets WCAG AA (4.5:1) on Black #1B1B1B.
export default {
	name: "camunda-dark",
	type: "dark",
	colors: {
		"editor.background": "#1B1B1B",
		"editor.foreground": "#FFFFFF",
	},
	tokenColors: [
		{ settings: { foreground: "#FFFFFF" } },
		{ scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#8D8D8D" } },
		{ scope: ["string", "string.quoted", "markup.inline.raw"], settings: { foreground: "#CBF05A" } },
		{
			scope: ["keyword", "storage", "keyword.control", "keyword.operator.word", "support.function.builtin"],
			settings: { foreground: "#8785FF" },
		},
		{
			scope: ["constant", "constant.numeric", "constant.language", "variable.parameter", "support.constant"],
			settings: { foreground: "#FF905C" },
		},
		{ scope: ["entity.name.function", "support.function", "entity.name.command"], settings: { foreground: "#E0F69C" } },
		{ scope: ["entity.name.tag", "entity.name.type", "support.type"], settings: { foreground: "#A5A4FF" } },
		{ scope: ["variable", "variable.other"], settings: { foreground: "#FFFFFF" } },
		{ scope: ["punctuation", "keyword.operator"], settings: { foreground: "#BBBBBB" } },
	],
};
