// The manifest of the build.
//
// The manifest lists every file of the build with the hash of its content.
// The build writes it into the build itself, the deploy uploads it to the
// bucket and reads it back on the next run, so it knows which files are
// already there.
//
//   node scripts/manifest.mjs generate dist
//   node scripts/manifest.mjs compare dist/.inwa/manifest.json .inwa/remote-manifest.json
//
// The hash is the only thing that is compared: a file is the same file when
// its bytes are the same. The modification time is not used, a checkout and
// an artifact download do not keep it.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MANIFEST_VERSION = 2;

// The manifest is part of the build, and the key it has in the bucket.
export const MANIFEST_KEY = '.inwa/manifest.json';

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Walks the directory and returns the manifest of the files it holds. The
// paths are relative to the directory and always use slashes. The manifest
// itself is left out, it cannot hold its own hash.
export async function buildManifest(dir, options = {}) {
  const { ignore = [] } = options;
  const root = resolve(dir);
  const files = {};

  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = join(current, entry.name);
      const key = relative(root, path).split(sep).join('/');
      if (key === MANIFEST_KEY) continue;
      if (ignore.some((pattern) => pattern.test(key))) continue;
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      files[key] = { hash: await hashFile(path) };
    }
  }

  await walk(root);
  return { version: MANIFEST_VERSION, generatedAt: new Date().toISOString(), files };
}

// Compares the manifest of the build with the manifest of the bucket.
//
//   added     the file is not in the bucket yet
//   changed   the file is in the bucket, but its content is not the same
//   unchanged the file is in the bucket with the same content
//   removed   the file is in the bucket, but it is not part of the build
export function compareManifests(local, remote) {
  const added = [];
  const changed = [];
  const unchanged = [];
  const previous = remote?.files ?? {};

  for (const [path, entry] of Object.entries(local.files)) {
    const before = previous[path];
    if (!before) {
      added.push(path);
      continue;
    }
    if (before.hash !== entry.hash) {
      changed.push(path);
      continue;
    }
    unchanged.push(path);
  }

  const removed = Object.keys(previous).filter((path) => !local.files[path]);

  return { added, changed, unchanged, removed };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);

  if (command === 'generate') {
    const [dir, out = join(dir, MANIFEST_KEY)] = args;
    const manifest = await buildManifest(dir);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify(manifest));
    console.log(`${Object.keys(manifest.files).length} files written to ${out}`);
    return;
  }

  if (command === 'compare') {
    const [localPath, remotePath] = args;
    const local = JSON.parse(await readFile(localPath, 'utf8'));
    const remote = JSON.parse(await readFile(remotePath, 'utf8'));
    const result = compareManifests(local, remote);
    console.log(
      `${result.added.length} added, ${result.changed.length} changed, ` +
        `${result.unchanged.length} unchanged, ${result.removed.length} removed`,
    );
    for (const path of [...result.added, ...result.changed, ...result.removed]) {
      console.log(`  ${path}`);
    }
    return;
  }

  console.error('usage: manifest.mjs generate <dir> [file] | manifest.mjs compare <local> <remote>');
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
