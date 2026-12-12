/**
 * c8ctl-plugin-docker — PROTOTYPE, NOT WIRED.
 *
 * Contract-review artifact for camunda/smx#238 (chunk 3). It is not a default
 * plugin, nothing loads or installs it, and it changes no c8ctl behavior. The
 * integration with `c8 cluster start` (runtime handoff, menu, first-use
 * install) is still open and deliberately absent here.
 *
 * To try it by hand:
 *   c8 load plugin --from file:///<checkout>/prototypes/c8ctl-plugin-docker
 *   c8 cluster-docker start [<minor>] [--with hub,optimize | --with hub-only]
 *   c8 cluster-docker status
 *   c8 cluster-docker stop [--purge]
 *   c8 unload plugin c8ctl-plugin-docker
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { composeArgs, releaseUrl, resolveProfile } from './profiles.js';

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf-8'));
const { defaultVersion, composeFile, releaseUrl: releaseUrlTemplate } = pkg.c8ctl;
const PROJECT = 'c8ctl-docker';

const runtime = () => globalThis.c8ctl;
const log = (...a) => (runtime()?.getLogger?.() ?? console).info(...a);

function dataDir({ create = true } = {}) {
	const base = runtime()?.getUserDataDir?.() ?? join(process.cwd(), '.c8ctl-docker');
	const dir = join(base, 'docker');
	if (create) mkdirSync(dir, { recursive: true });
	return dir;
}

const stateFile = () => join(dataDir(), 'state.json');
const readState = () => (existsSync(stateFile()) ? JSON.parse(readFileSync(stateFile(), 'utf-8')) : null);

function docker(args) {
	const r = spawnSync('docker', args, { stdio: 'inherit' });
	if (r.error) throw new Error(`docker not found or not runnable: ${r.error.message}`);
	if (r.status !== 0) throw new Error(`docker ${args.slice(0, 1).join(' ')} … exited with ${r.status}`);
}

/** Pull the released Compose zip for one minor (decision: pull released distributions, never bundle). */
async function pullRelease(version) {
	const dir = join(dataDir(), `docker-compose-${version}`);
	if (existsSync(join(dir, composeFile))) return dir;
	const url = releaseUrl(releaseUrlTemplate, version);
	log(`Downloading ${url}`);
	const res = await fetch(url);
	if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} for ${url}`);
	mkdirSync(dir, { recursive: true });
	const zip = `${dir}.zip`;
	writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
	// TODO(contract): verify the release's cosign bundle before extracting.
	// Node has no built-in unzip. Try `unzip`, then `tar` (bsdtar reads zip on macOS and Windows).
	// TODO(contract): a real plugin should extract in-process instead of needing either tool.
	const extracted = [
		['unzip', ['-o', '-q', zip, '-d', dir]],
		['tar', ['-xf', zip, '-C', dir]],
	].some(([cmd, args]) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0);
	if (!extracted) throw new Error(`Could not extract ${zip}: needs \`unzip\` or a zip-capable \`tar\` (bsdtar).`);
	if (!existsSync(join(dir, composeFile))) {
		throw new Error(`Release docker-compose-${version} has no ${composeFile} (the profiles file ships with camunda-distributions chunk 2).`);
	}
	return dir;
}

export const metadata = {
	name: 'c8ctl-plugin-docker',
	description: 'PROTOTYPE (not wired): run Camunda 8 with the released Docker Compose file',
	commands: {
		'cluster-docker': {
			description: 'PROTOTYPE: start, status or stop Camunda 8 in Docker Compose',
			passthrough: true,
			flagsHint: [
				'--with <list>   (start) hub, optimize or hub-only; the cluster + Connectors unit is always included',
				'--purge         (stop) Also remove volumes (docker compose down -v)',
			],
			subcommands: [
				{ name: 'start', description: 'Pull the released Compose file for <minor> and start the selected profile' },
				{ name: 'status', description: 'docker compose ps for the running profile' },
				{ name: 'stop', description: 'docker compose stop (keeps data); --purge runs down -v' },
			],
		},
	},
};

export const commands = {
	'cluster-docker': async (args, _flags, ctx) => {
		const { positionals, values } = parseArgs({
			args,
			allowPositionals: true,
			options: { with: { type: 'string', multiple: true }, purge: { type: 'boolean' } },
		});
		const [verb = 'status', versionArg] = positionals;

		if (verb === 'start') {
			const version = versionArg ?? defaultVersion;
			const { profile, notes } = resolveProfile(values.with ?? []);
			for (const n of notes) log(n);
			if (ctx?.dryRun) {
				const dir = join(dataDir({ create: false }), `docker-compose-${version}`);
				console.log(JSON.stringify({ dryRun: true, url: releaseUrl(releaseUrlTemplate, version), profile,
					command: ['docker', ...composeArgs({ dir, composeFile, project: PROJECT, profile }, 'start')] }));
				return;
			}
			const dir = await pullRelease(version);
			const state = { version, profile, dir, composeFile, project: PROJECT };
			docker(composeArgs(state, 'start'));
			writeFileSync(stateFile(), JSON.stringify(state, null, 2));
			log(`Camunda ${version} (${profile}) is running.`);
			return;
		}

		const state = readState();
		if (!state) {
			log('No Docker Compose cluster started by this plugin.');
			return;
		}
		if (verb === 'status') return docker(composeArgs(state, 'status'));
		if (verb === 'stop') {
			docker(composeArgs(state, 'stop', { purge: values.purge }));
			if (values.purge) writeFileSync(stateFile(), 'null');
			return;
		}
		throw new Error(`Unknown subcommand "${verb}". Use start, status or stop.`);
	},
};
