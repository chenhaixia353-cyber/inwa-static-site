// The manifest of the build.
//
// The manifest lists every file of the build with its modification time, its
// size and a content hash. The deploy writes the manifest of the build into
// the bucket and reads it back on the next run, so it knows which files are
// already there.
//
//   node scripts/manifest.mjs generate dist .inwa/manifest.json
//   node scripts/manifest.mjs compare .inwa/manifest.json .inwa/remote-manifest.json
//
// The modification time is the first thing that is compared: a file whose
// time did not move is the same file. The hash settles the files whose time
// did move, because a checkout does not keep the times: in CI every file of
// the build looks new, while two builds of the same sources produce the same
// bytes. The time is recorded all the same, it tells how fresh a file in the
// bucket is.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MANIFEST_VERSION = 1;

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Walks the directory and returns the manifest of the files it holds. The
// paths are relative to the directory and always use slashes.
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
      if (ignore.some((pattern) => pattern.test(key))) continue;
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await stat(path);
      files[key] = {
        mtime: info.mtime.toISOString(),
        size: info.size,
        hash: await hashFile(path),
      };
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
//   touched   the file is unchanged, but its modification time did move
//   removed   the file is in the bucket, but it is not part of the build
export function compareManifests(local, remote) {
  const added = [];
  const changed = [];
  const unchanged = [];
  const touched = [];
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
    if (before.mtime !== entry.mtime) touched.push(path);
  }

  const removed = Object.keys(previous).filter((path) => !local.files[path]);

  return { added, changed, unchanged, touched, removed };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);

  if (command === 'generate') {
    const [dir, out] = args;
    const manifest = await buildManifest(dir);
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
        `${result.unchanged.length} unchanged (${result.touched.length} of them moved), ` +
        `${result.removed.length} removed`,
    );
    for (const path of [...result.added, ...result.changed, ...result.removed]) {
      console.log(`  ${path}`);
    }
    return;
  }

  console.error('usage: manifest.mjs generate <dir> <file> | manifest.mjs compare <local> <remote>');
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
