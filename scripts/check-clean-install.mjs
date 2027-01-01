// Installs the packed package on its own and loads every entry. In this
// repository a dependency we forgot to declare is still found, because some
// development dependency brings it in. Run `npm run build` first.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const optionalPeers = Object.keys(pkg.peerDependenciesMeta);

// These have to load without any optional peer.
const standalone = (entry) =>
  ['.', './errors'].includes(entry) || entry.endsWith('/workflow');

const dir = mkdtempSync(join(tmpdir(), 'zeitlich-'));
const run = (command, args, cwd) =>
  execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/** Loads an entry in its own process; answers with the error, if any. */
function load(entry, format) {
  const name = JSON.stringify(pkg.name + entry.slice(1));
  const code =
    format === 'esm'
      ? `await import(${name}).catch((e) => console.log(e.message))`
      : `try { require(${name}) } catch (e) { console.log(e.message) }`;
  const type = format === 'esm' ? 'module' : 'commonjs';
  return run('node', [`--input-type=${type}`, '-e', code], dir).trim();
}

const failures = [];
try {
  run('npm', ['pack', '--ignore-scripts', '--pack-destination', dir]);
  writeFileSync(join(dir, 'package.json'), '{ "private": true }');
  const tarball = `./${pkg.name}-${pkg.version}.tgz`;
  run('npm', ['install', '--no-audit', '--no-fund', tarball], dir);

  for (const entry of Object.keys(pkg.exports)) {
    for (const format of ['esm', 'cjs']) {
      const error = load(entry, format).split('\n')[0];
      const missing = /^Cannot find (?:package|module) '([^']+)'/.exec(error);
      const isOptionalPeer = optionalPeers.some(
        (peer) => missing?.[1] === peer || missing?.[1].startsWith(`${peer}/`),
      );
      if (error && (standalone(entry) || !isOptionalPeer)) {
        failures.push(`${entry} (${format}): ${error}`);
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`Broken in a clean install:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('Every entry loads in a clean install.');
