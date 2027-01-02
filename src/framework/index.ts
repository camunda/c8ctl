// Public barrel for the `framework` layer.
//
// Other layers (commands, utils) and the composition root MUST import framework
// symbols through this barrel (`../framework/index.ts`), never from deep
// framework files. Intra-framework imports use direct sibling paths. Enforced by
// tests/unit/layering-import-boundary.test.ts (Rules A and B).
export * from "./argv-parser.ts";
export * from "./command-framework.ts";
export * from "./command-registry.ts";
export * from "./command-validation.ts";
export * from "./extensions.ts";
export * from "./login-target.ts";
export * from "./plugins/plugin-compat.ts";
export * from "./plugins/plugin-flags.ts";
export * from "./plugins/plugin-loader.ts";
export * from "./plugins/plugin-manifest.ts";
export * from "./plugins/plugin-registry.ts";
export * from "./plugins/plugin-version.ts";
export * from "./ui/catalog.ts";
export * from "./ui/completion.ts";
export * from "./ui/help.ts";
export * from "./ui/prompt.ts";
