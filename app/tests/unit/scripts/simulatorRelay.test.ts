import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';

// Exercise the simulator's Make entry point. Replace npm with a probe that loads
// the same development env and Next config, without starting a server.
const root = mkdtempSync(join(tmpdir(), 'few-simulator-relay-'));
const app = join(root, 'app');
const bin = join(root, 'bin');
beforeAll(() => {
  mkdirSync(app);
  mkdirSync(bin);
  copyFileSync('../Makefile', join(root, 'Makefile'));
  for (const file of ['package.json', '.env.development', 'next.config.mjs']) {
    copyFileSync(file, join(app, file));
  }
  // next.config.mjs hashes the installed Marmot patch when the config loads.
  symlinkSync(resolve('patches'), join(app, 'patches'), 'dir');
  symlinkSync(resolve('node_modules'), join(app, 'node_modules'), 'dir');
  writeFileSync(join(bin, 'npm'), `#!/bin/sh
exec node --input-type=module <<'JS'
import nextEnv from '@next/env';
import config from './next.config.mjs';
nextEnv.loadEnvConfig(process.cwd(), true);
const development = config('phase-development-server');
const rewrites = await development.rewrites?.() ?? [];
console.log(JSON.stringify({ relay: process.env.NEXT_PUBLIC_RELAYS, rewrites }));
JS
`, { mode: 0o700 });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

it.each([
  [undefined, 'wss://markus-mbp4.fritz.box', undefined],
  ['relay.test:7777', 'ws://relay.test:7777', 'http://relay.test:7777/'],
  ['ws://relay.test:8080/room', 'ws://relay.test:8080/room', 'http://relay.test:8080/room'],
  ['wss://relay.test', 'wss://relay.test', undefined],
])('configures the simulator for the relay override %s', (override, relay, destination) => {
  const args = ['--no-print-directory', '-s', 'simulator-app'];
  if (override) args.push(`SIMULATOR_RELAY=${override}`);
  const output = execFileSync('make', args, {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, NODE_ENV: 'development', NEXT_PUBLIC_BUILD_VERSION: 'test' },
  });
  expect(JSON.parse(output)).toEqual({
    relay,
    rewrites: destination ? [{ source: '/simulator-relay{/}?', destination }] : [],
  });
});
