// Run with: node --test prototypes/c8ctl-plugin-docker/profiles.test.js
// Not part of c8ctl's unit suite (tests/unit/ only).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeArgs, releaseUrl, resolveProfile } from './profiles.js';

test('no --with starts light (cluster + Connectors, the C8Run defaults)', () => {
	assert.deepEqual(resolveProfile([]), { profile: 'light', notes: [] });
	assert.equal(resolveProfile(['cluster,connectors']).profile, 'light');
});

test('hub and optimize map to full; a single one says why', () => {
	assert.deepEqual(resolveProfile(['hub,optimize']), { profile: 'full', notes: [] });
	assert.deepEqual(resolveProfile(['hub', 'optimize']), { profile: 'full', notes: [] });
	assert.equal(resolveProfile(['hub']).profile, 'full');
	assert.equal(resolveProfile(['optimize']).notes.length, 1);
});

test('hub-only is the standalone Hub and cannot carry other components', () => {
	assert.equal(resolveProfile(['hub-only']).profile, 'hub-only');
	assert.throws(() => resolveProfile(['hub-only,optimize']), /cannot be combined/);
	assert.throws(() => resolveProfile(['postgres']), /Unknown --with value/);
});

test('release URL is per minor', () => {
	const t = 'https://x/docker-compose-{version}/docker-compose-{version}.zip';
	assert.equal(releaseUrl(t, '8.10'), 'https://x/docker-compose-8.10/docker-compose-8.10.zip');
	assert.throws(() => releaseUrl(t, '8.10.3'), /minor/);
});

test('status and stop map to docker compose ps / stop / down -v', () => {
	const s = { dir: '/d', composeFile: 'docker-compose-profiles.yaml', project: 'p', profile: 'light' };
	const base = ['compose', '--project-directory', '/d', '-f', '/d/docker-compose-profiles.yaml', '-p', 'p', '--profile', 'light'];
	assert.deepEqual(composeArgs(s, 'start'), [...base, 'up', '-d', '--wait']);
	assert.deepEqual(composeArgs(s, 'status'), [...base, 'ps', '--format', 'json']);
	assert.deepEqual(composeArgs(s, 'stop'), [...base, 'stop']);
	assert.deepEqual(composeArgs(s, 'stop', { purge: true }), [...base, 'down', '-v']);
});
