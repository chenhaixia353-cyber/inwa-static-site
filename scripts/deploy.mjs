// Deploys the site to the Tencent Cloud COS bucket from the local machine.
//
//   npm run deploy
//
// The build is described by a manifest: every file of the build with the
// hash of its content. The build writes it to `dist/.inwa/manifest.json`, the
// deploy uploads it to the bucket under the same key and reads it back on
// the next run, so it knows which files are already there.
//
// The deploy reads the manifest of the bucket first and uploads only the
// files that changed and the files that are not in the bucket yet. A bucket
// without a manifest is deployed in full. The files that are no longer part
// of the build are removed from the bucket, unless COS_CLEAN is false.
//
// The bucket, region and CAM key come from the environment or from a `.env`
// file in the project root:
//
//   COS_BUCKET=inwa-1250000000
//   COS_REGION=ap-guangzhou
//   COS_SECRET_ID=...
//   COS_SECRET_KEY=...
//
// TENCENTCLOUD_SECRET_ID/TENCENTCLOUD_SECRET_KEY and
// TENCENT_CLOUD_SECRET_ID/TENCENT_CLOUD_SECRET_KEY are accepted as well.
// Set COS_CLEAN=false to keep the files that are no longer part of the
// build, and COSCLI_PATH to use a coscli that is already installed.
//
//   --skip-build  deploy the dist that is already there
//   --dry-run     show what would be uploaded, without touching the bucket

import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { MANIFEST_KEY, buildManifest, compareManifests } from './manifest.mjs';

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(projectDir, 'dist');
const stateDir = join(projectDir, '.inwa');
const manifestFile = join(distDir, MANIFEST_KEY);
const remoteManifestFile = join(stateDir, 'remote-manifest.json');
const manifestKey = MANIFEST_KEY;
// The manifest of the case assets, the first version of this file. It is
// removed from the bucket once the new manifest is in place.
const legacyManifestKey = '.inwa/assets-cases.json';

const coscliVersion = '1.0.9';
const cacheDir = join(projectDir, '.cache');
const coscliPath = join(cacheDir, `coscli-v${coscliVersion}`);

const assetsMeta = 'Cache-Control:public, max-age=31536000, immutable';
const pagesMeta = 'Cache-Control:no-cache';

// The values that are not part of the environment yet come from `.env`.
async function loadEnvFile() {
  let source;
  try {
    source = await readFile(join(projectDir, '.env'), 'utf8');
  } catch {
    return;
  }
  for (const line of source.split('\n')) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || line.trimStart().startsWith('#')) continue;
    const value = match[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}

function run(command, args, options = {}) {
  const { allowFailure = false, ...rest } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...rest });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 || allowFailure) resolve(code);
      else reject(new Error(`${command} exited with ${code}`));
    });
  });
}

// Runs coscli and keeps the error output, so a missing object can be told
// apart from a broken connection.
function runQuiet(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], ...options });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

function platformAsset() {
  const os = { darwin: 'darwin', linux: 'linux', win32: 'windows' }[process.platform];
  const arch = { x64: 'amd64', arm64: 'arm64', ia32: '386' }[process.arch];
  if (!os || !arch) {
    throw new Error(`no coscli build for ${process.platform} ${process.arch}`);
  }
  return `coscli-v${coscliVersion}-${os}-${arch}${os === 'windows' ? '.exe' : ''}`;
}

// Downloads coscli into the project cache so that the deploy works without
// a globally installed copy.
async function ensureCoscli() {
  if (process.env.COSCLI_PATH) return process.env.COSCLI_PATH;

  const existing = await stat(coscliPath).catch(() => null);
  if (existing?.isFile()) {
    await chmod(coscliPath, 0o755);
    return coscliPath;
  }

  const asset = platformAsset();
  const url = `https://github.com/tencentyun/coscli/releases/download/v${coscliVersion}/${asset}`;
  console.log(`downloading ${asset}`);
  await mkdir(dirname(coscliPath), { recursive: true });
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`could not download coscli: ${response.status} ${response.statusText}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(coscliPath));
  await chmod(coscliPath, 0o755);
  return coscliPath;
}

// The filters of coscli match the paths of the local files as they are
// written on the command line. Running the upload from inside the build
// directory makes them the same as the keys of the bucket.
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function chunk(items, size) {
  const groups = [];
  for (let index = 0; index < items.length; index += size) {
    groups.push(items.slice(index, index + size));
  }
  return groups;
}

await loadEnvFile();

const bucket = process.env.COS_BUCKET;
const region = process.env.COS_REGION;
const secretId =
  process.env.COS_SECRET_ID ??
  process.env.TENCENTCLOUD_SECRET_ID ??
  process.env.TENCENT_CLOUD_SECRET_ID;
const secretKey =
  process.env.COS_SECRET_KEY ??
  process.env.TENCENTCLOUD_SECRET_KEY ??
  process.env.TENCENT_CLOUD_SECRET_KEY;

const dryRun = process.argv.includes('--dry-run');
const skipBuild = process.argv.includes('--skip-build');
const clean = (process.env.COS_CLEAN || 'true') === 'true';

const missing = [];
if (!bucket) missing.push('COS_BUCKET');
if (!region) missing.push('COS_REGION');
if (!secretId) missing.push('COS_SECRET_ID');
if (!secretKey) missing.push('COS_SECRET_KEY');
if (missing.length > 0) {
  if (!dryRun) {
    console.error(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set`);
    console.error('put them in the environment or in a .env file in the project root');
    process.exit(1);
  }
  console.log(`dry run: ${missing.join(', ')} are not set, the bucket is not read`);
}

if (!skipBuild) {
  console.log('building the site');
  try {
    await run(process.execPath, ['node_modules/astro/astro.js', 'build', '--base', '/'], {
      cwd: projectDir,
      env: { ...process.env, SITE_URL: process.env.SITE_URL || 'https://i-space.design' },
    });
  } catch {
    console.error('the build failed');
    process.exit(1);
  }
}

const build = await stat(distDir).catch(() => null);
if (!build?.isDirectory()) {
  console.error('there is no build in dist, run the build first');
  process.exit(1);
}

const coscli = await ensureCoscli();
const endpoint = `cos.${region}.myqcloud.com`;
const credentials = [
  '--secret-id',
  secretId ?? '',
  '--secret-key',
  secretKey ?? '',
  '--endpoint',
  endpoint,
];
// The bucket rejected a higher request rate during the full deploy of the
// images, and a rejected request is retried, which reads the body again and
// shows as a progress over 100 percent. A deploy now sends a few dozen small
// files, so it runs four routines of two threads each; the retries wait ten
// seconds, the longest coscli takes.
//
// coscli writes its logs and its checkpoint into `coscli_output` next to the
// files it uploads, and refuses to upload a directory that holds it, so the
// output goes next to the manifest instead.
const coscliOutput = join(stateDir, 'coscli-output');
const transfer = [
  '--routines',
  '4',
  '--thread-num',
  '2',
  '--retry-num',
  '10',
  '--err-retry-num',
  '10',
  '--err-retry-interval',
  '10',
  '--check-point',
  '--fail-output-path',
  coscliOutput,
  '--process-log-path',
  coscliOutput,
];

// The manifest of the build: every file with the hash of its content. The
// build writes it into dist, a dist that was built without one gets it here.
await mkdir(stateDir, { recursive: true });
let manifest = await readFile(manifestFile, 'utf8')
  .then((source) => JSON.parse(source))
  .catch(() => null);
if (!manifest) {
  console.log('the build has no manifest, writing one');
  manifest = await buildManifest(distDir);
  await mkdir(dirname(manifestFile), { recursive: true });
  await writeFile(manifestFile, JSON.stringify(manifest));
}
console.log(`${Object.keys(manifest.files).length} files in the build`);

// The manifest of the bucket tells which files are already there. A bucket
// that has none, or one that cannot be read, is deployed in full.
let remote = null;
if (missing.length === 0) {
  await rm(remoteManifestFile, { force: true });
  const download = await runQuiet(coscli, [
    'cp',
    `cos://${bucket}/${manifestKey}`,
    remoteManifestFile,
    ...credentials,
  ]);
  if (download.code !== 0) {
    console.log(`the manifest of the bucket could not be read: ${download.stderr.trim()}`);
  } else {
    remote = await readFile(remoteManifestFile, 'utf8')
      .then((source) => JSON.parse(source))
      .catch(() => null);
  }
} else {
  remote = await readFile(remoteManifestFile, 'utf8')
    .then((source) => JSON.parse(source))
    .catch(() => null);
}

if (!remote) {
  console.log('the bucket has no manifest, every file of the build is new');
}

const { added, changed, unchanged, removed } = compareManifests(manifest, remote);
const upload = [...added, ...changed];
console.log(
  `${upload.length} files to upload (${added.length} new, ${changed.length} changed), ` +
    `${unchanged.length} unchanged, ${removed.length} to remove`,
);

if (dryRun) {
  for (const path of upload) console.log(`  upload ${path}`);
  for (const path of removed) console.log(`  remove ${path}`);
  console.log('dry run: nothing was written to the bucket');
  process.exit(0);
}

// The pages are read again on every visit, the images and the hashed bundles
// can stay in the browser cache for a year. Each group carries its own
// Cache-Control.
const isAsset = (path) => path.startsWith('assets/') || path.startsWith('_astro/');
const groups = [
  {
    name: 'assets',
    test: isAsset,
    meta: assetsMeta,
  },
  {
    name: 'pages',
    test: (path) => !isAsset(path),
    meta: pagesMeta,
  },
];

try {
  for (const group of groups) {
    const files = upload.filter(group.test);
    if (files.length === 0) continue;
    for (const part of chunk(files, 50)) {
      console.log(`uploading ${part.length} ${group.name}`);
      for (const path of part) console.log(`  ${path}`);
      const pattern = part.map(escapeRegExp).join('|');
      await run(
        coscli,
        [
          'cp',
          '-r',
          './',
          `cos://${bucket}/`,
          '--include',
          `^(${pattern})$`,
          '--meta',
          group.meta,
          ...transfer,
          ...credentials,
        ],
        { cwd: distDir },
      );
    }
  }
} catch {
  console.error('the files could not be uploaded');
  process.exit(1);
}

if (clean && removed.length > 0) {
  for (const path of removed) {
    console.log(`removing ${path}`);
    const deletion = await runQuiet(coscli, [
      'rm',
      `cos://${bucket}/${path}`,
      '--force',
      ...credentials,
    ]);
    if (deletion.code !== 0 && !/not found|NoSuchKey|404/i.test(deletion.stderr)) {
      console.error(deletion.stderr.trim());
      console.error(`${path} could not be removed`);
      process.exit(1);
    }
  }
}

// The manifest goes last, so a deploy that fails halfway uploads the same
// files again on the next run.
console.log(`uploading the manifest to cos://${bucket}/${manifestKey}`);
try {
  await run(
    coscli,
    [
      'cp',
      manifestFile,
      `cos://${bucket}/${manifestKey}`,
      '--meta',
      pagesMeta,
      ...transfer,
      ...credentials,
    ],
    { cwd: projectDir },
  );
} catch {
  console.error('the manifest could not be uploaded');
  process.exit(1);
}

// The manifest of the case assets is not used anymore.
if (remote) {
  const legacy = await runQuiet(coscli, [
    'rm',
    `cos://${bucket}/${legacyManifestKey}`,
    '--force',
    ...credentials,
  ]);
  if (legacy.code === 0) {
    console.log(`removed the old manifest cos://${bucket}/${legacyManifestKey}`);
  }
}

console.log('done');
