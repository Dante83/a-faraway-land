#!/usr/bin/env node
//diagnose-object-textures — follow every Materials-tab texture from the project to the browser
//and say where it falls off. Read-only: it never writes, moves or deletes anything.
//
//  node editor/scripts/diagnose-object-textures.mjs [project] [--world <dist>] [--url <base>] [--asset <id|name>]
//
//  project  the project folder, or just its name under the projects root
//           (default sunken-shores; root = $ALAND_PROJECTS_ROOT or ~/Documents/webland/a-faraway-project)
//  --world  the dist folder the PAGE is served from (default <project>/dist — say so if your
//           explorer's serve.mjs points somewhere else, e.g. WORLD=… or --world …)
//  --url    the URL that folder is served at, to ask the server itself (e.g. http://localhost:8081/world/)
//  --asset  only this asset (id like obj-64, or part of its name like barrel)
//
//Each texture is checked at every hand-off, in order:
//  1. named in the project's objects.json (what the editor saved for the asset)
//  2. present in <project>/objects/textures/   (what save wrote)
//  3. named in <world>/objects.json             (what the build told the runtime to fetch)
//  4. present in <world>/objects/textures/      (what Compile Land copied and did not prune)
//  5. served by --url                           (what the browser actually gets)
//The first ✗ in a row is the broken link.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : null; };
const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));

const root = process.env.ALAND_PROJECTS_ROOT ? path.resolve(process.env.ALAND_PROJECTS_ROOT)
  : path.join(os.homedir(), 'Documents/webland/a-faraway-project');
const projArg = positional[0] || 'sunken-shores';
const project = fs.existsSync(projArg) ? path.resolve(projArg) : path.join(root, projArg);
const world = path.resolve(opt('world') || path.join(project, 'dist'));
const baseUrl = opt('url') ? opt('url').replace(/\/?$/, '/') : null;
const only = (opt('asset') || '').toLowerCase();

//The channels that hold FILENAMES (ObjectMaterial.TEX_CHANNELS). Everything else in a record
//(ormMetal, sides, normalFlipY, …) is a setting, not a file.
const CHANNELS = ['albedo', 'normal', 'orm', 'emissive'];

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return {__error: e.code || e.message}; } };
const exists = (p) => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } };
const when = (ms) => ms ? new Date(ms).toLocaleString() : '?';

function namesOf(cfg) {
  const out = [], seen = new Set();
  const lod = (cfg && cfg.lodMaterialTextures) || {};
  for (const store of [cfg && cfg.materialTextures].concat(Object.values(lod))) {
    if (!store) continue;
    for (const [matKey, rec] of Object.entries(store)) {
      for (const ch of CHANNELS) {
        const n = rec && rec[ch];
        if (typeof n === 'string' && n && !seen.has(n)) { seen.add(n); out.push({name: n, matKey, ch}); }
      }
    }
  }
  return out;
}

console.log('project  ' + project + (fs.existsSync(project) ? '' : '   ✗ DOES NOT EXIST'));
console.log('world    ' + world + (fs.existsSync(world) ? '' : '   ✗ DOES NOT EXIST'));
if (baseUrl) console.log('served   ' + baseUrl);

//--- the build's own record ------------------------------------------------------------------
const ledger = readJson(path.join(world, 'dist.json'));
if (ledger.__error) {
  console.log('\n✗ no readable dist.json in the world folder (' + ledger.__error + ') — is --world the folder Compile Land writes to?');
} else {
  console.log('\nbuild    "' + ledger.world + '" built ' + when(ledger.builtAt) + ' (buildId ' + ledger.buildId + ')');
  const objPhase = (ledger.phases || []).find((p) => p.name === 'objects');
  if (objPhase) console.log('         objects phase: ' + objPhase.done + ' of ' + objPhase.total + ' files copied');
  const texMissing = (ledger.missing || []).filter((m) => String(m.file).indexOf('objects/textures/') === 0);
  if (texMissing.length) {
    console.log('         ✗ ' + texMissing.length + ' texture copy failure(s) recorded:');
    texMissing.slice(0, 10).forEach((m) => console.log('             ' + m.file + '  ' + m.error));
  }
  if (ledger.pruned) console.log('         tidy removed: ' + JSON.stringify(ledger.pruned) +
    (ledger.pruned.objects ? '   ← if objects/textures was among these, this build predates the prune fix' : ''));
}

//Is the world folder even the one the editor compiles into? A build older than the project's
//newest texture is the tell.
const texDir = path.join(project, 'objects/textures');
let newestTex = 0;
try { for (const f of fs.readdirSync(texDir)) newestTex = Math.max(newestTex, fs.statSync(path.join(texDir, f)).mtimeMs); } catch (e) {}
if (!ledger.__error && newestTex && ledger.builtAt && ledger.builtAt < newestTex)
  console.log('         ⚠ this build is OLDER than the newest texture in the project (' + when(newestTex) +
    ') — recompile, or check the page is serving the dist you compiled into');

const distTexDir = path.join(world, 'objects/textures');
console.log('         ' + (fs.existsSync(distTexDir)
  ? 'world/objects/textures/ exists (' + fs.readdirSync(distTexDir).length + ' files)'
  : '✗ world/objects/textures/ DOES NOT EXIST'));

//--- per asset, per texture ------------------------------------------------------------------
const projObjs = readJson(path.join(project, 'objects.json'));
const distObjs = readJson(path.join(world, 'objects.json'));
if (projObjs.__error) { console.log('\n✗ cannot read ' + path.join(project, 'objects.json') + ' (' + projObjs.__error + ')'); process.exit(1); }
const distById = {};
for (const a of (distObjs.assets || [])) distById[a.id] = a;

let rows = 0, broken = 0;
const pending = [];
for (const a of (projObjs.assets || [])) {
  if (only && a.id.toLowerCase() !== only && String(a.name || '').toLowerCase().indexOf(only) < 0) continue;
  const tex = namesOf(a.config);
  if (!tex.length) continue;
  const d = distById[a.id];
  const distNames = new Set(d ? namesOf(d.config).map((t) => t.name) : []);
  console.log('\n' + a.id + '  "' + (a.name || '') + '"' + (d ? '' : '   (not in the build — not placed, or the build predates it)'));
  for (const t of tex) {
    rows++;
    const s1 = true;
    const s2 = exists(path.join(texDir, t.name));
    const s3 = distNames.has(t.name);
    const s4 = exists(path.join(distTexDir, t.name));
    //Near-misses: the same file under another case or extension is a naming bug, not a copy bug.
    let near = '';
    if (!s2) {
      try {
        const stem = t.name.replace(/\.[^.]+$/, '').toLowerCase();
        const hit = fs.readdirSync(texDir).filter((f) => f.toLowerCase().replace(/\.[^.]+$/, '') === stem);
        if (hit.length) near = '   project has: ' + hit.join(', ');
      } catch (e) {}
    }
    const row = {t, marks: [s1, s2, s3, s4], near};
    if (baseUrl) pending.push(fetch(baseUrl + 'objects/textures/' + encodeURIComponent(t.name))
      .then((r) => { row.http = r.status; }, (e) => { row.http = 'ERR ' + (e.cause && e.cause.code || e.message); })
      .then(() => row));
    else pending.push(Promise.resolve(row));
  }
}

const results = await Promise.all(pending);
let lastAsset = null;
for (const r of results) {
  const m = r.marks.map((ok) => ok ? '✓' : '✗');
  const http = r.http === undefined ? '' : '  served ' + (r.http === 200 ? '✓' : '✗ ' + r.http);
  const bad = r.marks.indexOf(false);
  if (bad >= 0 || (r.http !== undefined && r.http !== 200)) broken++;
  console.log('  ' + m.join(' ') + http + '  ' + r.t.name + '  (' + r.t.matKey + ' ' + r.t.ch + ')' + r.near);
}
console.log('\n  columns: project manifest · project file · build manifest · build file' + (baseUrl ? ' · server' : ''));

//--- verdict ---------------------------------------------------------------------------------
if (!rows) { console.log('\nNo Materials-tab textures found' + (only ? ' for "' + only + '"' : '') + '.'); process.exit(0); }
const first = (i) => results.some((r) => !r.marks[i]);
console.log('');
if (first(1)) console.log('→ Some files are named but NOT in the project folder: save never wrote them (re-assign them in the Materials tab, save).');
else if (first(2)) console.log('→ The build manifest does not name them: that build was made by an older compile.js. Reload the editor tab, compile again.');
else if (first(3)) console.log('→ The build names them but they are NOT in world/objects/textures: Compile Land did not copy them, or its tidy deleted them\n' +
  '  (fixed in 1cc8151). Reload the editor tab, compile again, and check the compile console for "object textures: N of N shipped".');
else if (results.some((r) => r.http !== undefined && r.http !== 200)) console.log('→ Every file is on disk but the server will not serve it: the page is not reading THIS world folder\n' +
  '  (check serve.mjs\'s "world:" line, WORLD=…, or a stale ./public copy from pack.mjs), or the server cannot read the file.');
else console.log('✓ Every link holds' + (baseUrl ? ', including the server' : ' on disk (pass --url to test the server too)') + '. If it is still white, it is not a missing file.');
process.exit(broken ? 1 : 0);
