/**
 * Integration-test preload: core does not import the cluster SDK as a value,
 * so tests that call `createClient()` directly (some during suite definition)
 * need its factory loaded before any test module runs.
 */
import { loadClusterSdk } from "../../src/core/client.ts";

await loadClusterSdk();
