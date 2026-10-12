import { defineConfig } from 'vite';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

//Where WORLDS live — outside the repo, so a project is a document you own rather than
//a directory in someone's source tree. Env-overridable so this is not pinned to one
//developer's home directory (tests and other machines set ALAND_PROJECTS_ROOT).
//
//A project is <projectsRoot>/<name>/, holding <name>.aland plus map.json, the sidecar
//manifests and the tile pyramids. The folder IS the container; the .aland file inside
//it is the handle you open.
const projectsRoot = process.env.ALAND_PROJECTS_ROOT
  ? path.resolve(process.env.ALAND_PROJECTS_ROOT)
  : path.resolve(os.homedir(), 'Documents/webland/a-faraway-project');

//The two write roots the editor may target, by name. The client sends a root NAME, never
//a filesystem path, so no request can widen where a write may land.
const WRITE_ROOTS = { repo: projectRoot, projects: projectsRoot };

//What a world is made of: JSON manifests, PNG tile pyramids and textures, raw Float32
//grids, imported meshes and audio. Anything else falls back to octet-stream.
const PROJECT_MIME = {
  '.json': 'application/json',
  '.aland': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.bin': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac',
  '.js': 'text/javascript'
};

//Resolve `rel` under `root`, refusing anything that escapes. Both halves matter:
//startsWith('..') catches traversal, isAbsolute catches a rel that resolves to another
//volume/absolute path. (The echo-engine mount below historically checked only the first.)
function resolveWithin(root, rel) {
  const target = path.resolve(root, rel);
  const back = path.relative(root, target);
  if (back.startsWith('..') || path.isAbsolute(back)) return null;
  return target;
}

//Projects that live OUTSIDE the projects root (created in a chosen folder, or imported).
//A project id stays a bare name everywhere — ?project=, write paths, /projects/<id>/… —
//and this registry maps an id to the folder that really holds it. An id with no entry is
//<projectsRoot>/<id>, exactly as before, so nothing existing changes. The registry sits
//inside the projects root so ALAND_PROJECTS_ROOT moves it along with the worlds.
const registryFile = path.join(projectsRoot, '.aland-registry.json');
async function readRegistry() {
  try {
    const doc = JSON.parse(await fs.readFile(registryFile, 'utf8'));
    return (doc && typeof doc.projects === 'object' && doc.projects) || {};
  } catch (e) { return {}; }
}
async function writeRegistry(projects) {
  await fs.mkdir(projectsRoot, {recursive: true});
  await fs.writeFile(registryFile, JSON.stringify({projects}, null, 2));
}
async function projectDir(id) {
  const reg = await readRegistry();
  return Object.prototype.hasOwnProperty.call(reg, id) ? reg[id] : path.join(projectsRoot, id);
}
//Resolve '<id>/rest/of/path' to a file on disk, honouring the registry. Same traversal
//guard as everywhere: the id is one segment and the remainder may not escape its folder.
async function resolveProjectFile(rel) {
  const parts = String(rel).replace(/^\/+/, '').split('/');
  const id = parts.shift();
  if (!id || id === '.' || id === '..' || id.startsWith('.')) return null;
  const base = await projectDir(id);
  return parts.length ? resolveWithin(base, parts.join('/')) : base;
}
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

//Serve the entire repo root so editor/index.html can <script>-include
///dist/a-land.v0.1.0.js and the runtime sources by absolute path. Worlds themselves
//are NOT here — they live under the projects root and are served read-only at
///projects/* by projectsPlugin below. Same files the hello-world example uses; the
//editor dogfoods the runtime instead of running a separate three.js viewport.
//
//appType: 'mpa' lets Vite serve any index.html it finds in subdirectories
//(/editor/index.html resolves naturally without /editor/ rewrite tricks).

//Tiny editor-API plugin. The editor POSTs base64 PNGs here; the dev server
//writes them under the project root using Node fs. This is the cross-browser
//replacement for the File System Access API (which Firefox doesn't ship).
//Same shape we'll port to Electron IPC in Phase F.
//
//Security: every write resolves under one of two NAMED roots (see WRITE_ROOTS) and is
//traversal-guarded by resolveWithin; the client never supplies a filesystem path. Bound
//to the dev server only — there's no exposure when the editor is later bundled into an
//Electron app (Vite isn't running there).
function editorApiPlugin() {
  return {
    name: 'a-land-editor-api',
    configureServer(server) {
      server.middlewares.use('/editor-api/write-file', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof body.path !== 'string' || typeof body.base64 !== 'string') {
            res.statusCode = 400;
            res.end('expected { path, base64 }');
            return;
          }
          //Which root this write is relative to. Defaults to the repo so every existing
          //caller keeps working unchanged. The client names a root; it never supplies a
          //filesystem path, and an unknown name is refused rather than defaulted — a
          //typo silently writing into the repo instead of the project would be the sort
          //of bug you find weeks later via git status.
          const rootName = body.root === undefined ? 'repo' : body.root;
          const base = WRITE_ROOTS[rootName];
          if (!base) {
            res.statusCode = 400;
            res.end('unknown root ' + JSON.stringify(rootName) + '; expected one of ' + Object.keys(WRITE_ROOTS).join(', '));
            return;
          }
          if (path.isAbsolute(body.path)) {
            res.statusCode = 403;
            res.end('absolute paths are not accepted; send a path relative to the chosen root');
            return;
          }
          const target = rootName === 'projects' ? await resolveProjectFile(body.path) : resolveWithin(base, body.path);
          if (!target) {
            res.statusCode = 403;
            res.end('path traversal blocked');
            return;
          }
          const rel = rootName === 'projects' ? body.path : path.relative(base, target);
          await fs.mkdir(path.dirname(target), {recursive: true});
          await fs.writeFile(target, Buffer.from(body.base64, 'base64'));
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, path: rel}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //The same write, with the bytes as the RAW body and path/root in the query string.
      //write-file's base64-in-JSON triples a file in browser memory (data URL, slice, the
      //stringified body) and a big imported model — a 3D ship — overflows Firefox's string
      //limit ("allocation size overflow") before a byte leaves the tab. Streamed to disk
      //here, so the server never holds it whole either. Same roots, same traversal guard.
      server.middlewares.use('/editor-api/write-raw', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const q = new URL(req.url, 'http://x').searchParams;
          const rel = q.get('path');
          const base = WRITE_ROOTS[q.get('root') || 'repo'];
          if (!rel || !base) {
            res.statusCode = 400;
            res.end('expected ?path=…&root=' + Object.keys(WRITE_ROOTS).join('|'));
            return;
          }
          const target = path.isAbsolute(rel) ? null
            : (q.get('root') === 'projects' ? await resolveProjectFile(rel) : resolveWithin(base, rel));
          if (!target) {
            res.statusCode = 403;
            res.end('path refused');
            return;
          }
          await fs.mkdir(path.dirname(target), {recursive: true});
          //Write to a temp name and rename, so an interrupted upload never leaves a
          //truncated GLB under the real name for the next load to choke on.
          const tmp = target + '.part';
          const fh = await fs.open(tmp, 'w');
          try { for await (const c of req) await fh.write(c); }
          finally { await fh.close(); }
          await fs.rename(tmp, target);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, path: q.get('root') === 'projects' ? rel : path.relative(base, target)}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Serve the projects root read-only at /projects/*.
      //
      //This mount is what makes projects-outside-the-repo possible at all. Tiles,
      //textures, GLBs and audio are fetched as PLAIN URLs by the RUNTIME (the tile
      //streamers, MaterialLibrary, the GLB loaders) — not by editor code that could be
      //taught a new convention. Vite's static server only covers the repo root, so
      //without this every one of those fetches 404s the moment a world moves out.
      //
      //Modelled on the echo-engine mount below, with two fixes: the full traversal
      //guard (see resolveWithin) and the MIME types a world actually needs.
      server.middlewares.use('/projects', async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        try {
          const rel = decodeURIComponent((req.url || '').split('?')[0]).replace(/^\/+/, '');
          const target = await resolveProjectFile(rel);
          if (!target) {
            res.statusCode = 403;
            res.end('path traversal blocked');
            return;
          }
          const data = await fs.readFile(target);
          res.statusCode = 200;
          res.setHeader('Content-Type', PROJECT_MIME[path.extname(target).toLowerCase()] || 'application/octet-stream');
          //Tiles are rewritten IN PLACE by save/bake at the same URL, so a cached tile
          //is stale terrain that looks like a bug in the compositor. Never cache.
          res.setHeader('Cache-Control', 'no-store');
          res.end(req.method === 'HEAD' ? undefined : data);
        } catch (err) {
          res.statusCode = (err && (err.code === 'ENOENT' || err.code === 'EISDIR')) ? 404 : 500;
          res.end(String(err && err.message || err));
        }
      });

      //List every world under the projects root. A directory is a project iff it holds
      //<name>.aland OR (legacy) a map.json — a folder hand-copied in without a manifest
      //still opens, and gets one written on its first save.
      //
      //The Start Page's recents list was localStorage-only, so it could offer projects
      //that no longer existed and miss ones created outside the editor. This is the
      //ground truth.
      server.middlewares.use('/editor-api/list-projects', async (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          //Candidates: every folder under the projects root, plus every registered
          //project that lives elsewhere. A registered id wins over a same-named folder.
          const reg = await readRegistry();
          const cands = new Map();
          try {
            for (const e of await fs.readdir(projectsRoot, {withFileTypes: true})) {
              if (e.isDirectory() && !e.name.startsWith('.')) cands.set(e.name, path.join(projectsRoot, e.name));
            }
          } catch (e) {
            //No projects root yet (fresh machine) is fine — `root` lets the Start Page say
            //WHERE it looked, which "no projects found" alone never could.
            if (e.code !== 'ENOENT') throw e;
          }
          for (const [id, dir] of Object.entries(reg)) cands.set(id, dir);
          const out = [];
          for (const [id, dir] of cands) {
            const mapPath = path.join(dir, 'map.json');
            const alandPath = path.join(dir, id + '.aland');
            try {
              const map = JSON.parse(await fs.readFile(mapPath, 'utf8'));
              const b = map.bounds || {};

              let manifest = null, formatVersion = null;
              try {
                const doc = JSON.parse(await fs.readFile(alandPath, 'utf8'));
                if (doc && doc.__aland__ === 'A-LAND-PROJECT') {
                  manifest = true;
                  formatVersion = doc.formatVersion || null;
                }
              } catch (e3) { /* legacy project — no manifest yet */ }

              //Prefer the manifest's mtime when there is one: it is written last by a
              //save, so it is the truest "when did I last work on this".
              const st = await fs.stat(manifest ? alandPath : mapPath);

              out.push({
                name: id,
                //The project ID: the bare name, which is what ?project= and the sanitizer want.
                path: id,
                dir,                       //absolute, so the UI can answer "where is it?"
                external: Object.prototype.hasOwnProperty.call(reg, id),
                size: b.size || null,
                heightEncoding: b.heightEncoding || b.verticalRange || null,
                baseHeight: (b.baseHeight == null ? null : b.baseHeight),
                schema: map.version || null,
                manifest: !!manifest,
                formatVersion,
                modified: st.mtimeMs,
              });
            } catch (e2) { /* not a project (no/!parseable map.json) — skip */ }
          }
          out.sort((a, b) => b.modified - a.modified);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, projects: out, root: projectsRoot}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Browse the machine's folders for the Start Page's folder picker. A browser cannot
      //hand a web page an absolute path, so the picker is drawn by the page and fed from
      //here. Directories only — file names are never listed — and dev-server-only, like
      //the rest of this API.
      server.middlewares.use('/editor-api/list-dirs', async (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const q = new URL(req.url, 'http://x').searchParams;
          let dir = q.get('path') || projectsRoot;
          if (!path.isAbsolute(dir)) { res.statusCode = 400; res.end('absolute path required'); return; }
          dir = path.resolve(dir);
          let entries;
          try { entries = await fs.readdir(dir, {withFileTypes: true}); }
          catch (e) {
            //A folder that is not there yet (a fresh projects root) falls back to its
            //nearest existing parent rather than failing the picker.
            if (e.code === 'ENOENT') { dir = path.dirname(dir); entries = await fs.readdir(dir, {withFileTypes: true}); }
            else throw e;
          }
          const dirs = [];
          for (const e of entries) {
            if (!e.isDirectory() || e.name.startsWith('.')) continue;
            const isProject = await fs.stat(path.join(dir, e.name, 'map.json')).then(() => true, () => false);
            dirs.push({name: e.name, isProject});
          }
          dirs.sort((a, b) => a.name.localeCompare(b.name));
          const parent = path.dirname(dir);
          const isProject = await fs.stat(path.join(dir, 'map.json')).then(() => true, () => false);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, path: dir, parent: parent === dir ? null : parent,
                                  home: os.homedir(), projectsRoot, isProject, dirs}));
        } catch (err) {
          res.statusCode = (err && (err.code === 'EACCES' || err.code === 'EPERM')) ? 403 : 500;
          res.end(String(err && err.message || err));
        }
      });

      //Open the OS's own file dialog on the machine running this dev server (that is the
      //user's machine) and return what they chose. mode=folder picks a directory;
      //mode=aland picks a project file. 501 when no dialog program exists, so the page can
      //fall back to its in-app folder picker. Returns {path:null} on cancel.
      server.middlewares.use('/editor-api/pick-path', async (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const q = new URL(req.url, 'http://x').searchParams;
          const folder = q.get('mode') === 'folder';
          let start = q.get('start') || '';
          if (!path.isAbsolute(start) || !(await fs.stat(start).then((st) => st.isDirectory(), () => false))) start = os.homedir();
          const {spawn} = await import('node:child_process');
          const run = (cmd, args) => new Promise((resolve) => {
            let out = '';
            let child;
            try { child = spawn(cmd, args); } catch (e) { resolve({missing: true}); return; }
            child.on('error', (e) => resolve({missing: e.code === 'ENOENT'}));
            child.stdout.on('data', (d) => { out += d; });
            child.on('close', (code) => resolve({code, out: out.trim()}));
          });
          const title = folder ? 'Choose a folder' : 'Find an A-Land project';
          const attempts = [];
          if (process.platform === 'darwin') {
            const script = folder
              ? `POSIX path of (choose folder with prompt "${title}" default location POSIX file "${start}")`
              : `POSIX path of (choose file with prompt "${title}" of type {"aland"} default location POSIX file "${start}")`;
            attempts.push(['osascript', ['-e', script]]);
          } else if (process.platform === 'win32') {
            const ps = folder
              ? `Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.SelectedPath='${start}'; if($d.ShowDialog() -eq 'OK'){$d.SelectedPath}`
              : `Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.OpenFileDialog; $d.InitialDirectory='${start}'; $d.Filter='A-Land project (*.aland)|*.aland'; if($d.ShowDialog() -eq 'OK'){$d.FileName}`;
            attempts.push(['powershell', ['-NoProfile', '-Command', ps]]);
          } else {
            const dir = start.replace(/\/?$/, '/');
            attempts.push(['zenity', ['--file-selection', '--title=' + title, '--filename=' + dir,
              ...(folder ? ['--directory'] : ['--file-filter=A-Land project | *.aland'])]]);
            attempts.push(['kdialog', folder ? ['--getexistingdirectory', start, '--title', title]
              : ['--getopenfilename', start, '*.aland|A-Land project', '--title', title]]);
          }
          for (const [cmd, args] of attempts) {
            const r = await run(cmd, args);
            if (r.missing) continue;
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            //Non-zero exit with no output is the dialog being cancelled.
            const chosen = r.code === 0 && r.out ? r.out.replace(/\/+$/, '') || '/' : null;
            res.end(JSON.stringify({ok: true, path: chosen}));
            return;
          }
          res.statusCode = 501;
          res.end('no native file dialog available on this machine');
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Add an existing world folder (anywhere on disk) to the project list. The world is
      //not copied: it is registered in place under a bare id, so edits land in the folder
      //the user pointed at.
      server.middlewares.use('/editor-api/import-project', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof body.dir !== 'string' || !path.isAbsolute(body.dir)) {
            res.statusCode = 400; res.end('expected { dir: <absolute folder>, name?: <project name> }'); return;
          }
          const dir = path.resolve(body.dir);
          try { JSON.parse(await fs.readFile(path.join(dir, 'map.json'), 'utf8')); }
          catch (e) {
            res.statusCode = 400;
            res.end('"' + dir + '" is not a world folder — it has no readable map.json');
            return;
          }
          const base = path.basename(dir);
          const id = String(body.name || base).trim();
          if (!PROJECT_ID_RE.test(id)) {
            res.statusCode = 400;
            res.end('project name must be 1-64 chars of letters, digits, dot, dash or underscore (got "' + id + '")');
            return;
          }
          const reg = await readRegistry();
          //Already in the list (same folder)? Idempotent — hand back the existing id.
          for (const [rid, rdir] of Object.entries(reg)) {
            if (path.resolve(rdir) === dir) { res.statusCode = 200; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ok: true, id: rid, dir, already: true})); return; }
          }
          if (path.dirname(dir) === path.resolve(projectsRoot) && base === id) {
            res.statusCode = 200; res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ok: true, id, dir, already: true})); return;
          }
          const taken = Object.prototype.hasOwnProperty.call(reg, id) ||
            await fs.stat(path.join(projectsRoot, id)).then(() => true, () => false);
          if (taken) {
            res.statusCode = 409;
            res.end('a project named "' + id + '" is already in your list — give this one a different name');
            return;
          }
          //The manifest is <id>.aland. If the project is imported under a new name, carry
          //the folder's existing manifest across so its settings are not lost to a
          //freshly synthesized one.
          if (id !== base) {
            const from = path.join(dir, base + '.aland'), to = path.join(dir, id + '.aland');
            const hasTo = await fs.stat(to).then(() => true, () => false);
            if (!hasTo) await fs.copyFile(from, to).catch(() => {});
          }
          reg[id] = dir;
          await writeRegistry(reg);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, id, dir}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });

      //Scaffold a new flat world by shelling out to src/python/new-world.sh.
      //
      //Python rather than generating tiles in the browser: an 8192 m world is 4095
      //tiles per pyramid, so a client-side scaffold means several thousand POSTs,
      //where the baker writes the lot in about four seconds. The wrapper script owns
      //its own venv, so there is nothing to install here.
      server.middlewares.use('/editor-api/new-world', async (req, res, next) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

          //Name becomes a directory: allow only a safe slug, never a path.
          const name = String(body.name || '').trim();
          if (!/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(name)) {
            res.statusCode = 400;
            res.end('name must be 1-64 chars of letters, digits, dash or underscore');
            return;
          }
          //Absent → default. PRESENT but out of range → reject, never silently substitute:
          //quietly turning a requested 99 m world into a 4096 m one is the sort of thing
          //you only discover much later, wondering why the map is the wrong size.
          let bad = null;
          const num = (v, lo, hi, dflt, label) => {
            if (v === undefined || v === null || v === '') return dflt;
            const n = Number(v);
            if (!Number.isFinite(n) || n < lo || n > hi) {
              bad = bad || `${label} must be a number in [${lo}, ${hi}] (got ${JSON.stringify(v)})`;
              return dflt;
            }
            return n;
          };
          const size = Math.round(num(body.size, 256, 65536, 4096, 'size'));
          const depth = Math.round(num(body.depth, 256, 65536, size, 'depth'));
          const encLo = num(body.encLo, -100000, 100000, 0, 'encLo');
          const encHi = num(body.encHi, -100000, 100000, 4000, 'encHi');
          if (!bad && !(encHi > encLo)) bad = 'envelope needs max > min';
          const baseH = num(body.baseHeight, encLo, encHi, encLo, 'baseHeight');
          //Absent = no sea (the .aland gets no settings.water.seaLevelM).
          const seaLevel = num(body.seaLevel, encLo, encHi, null, 'seaLevel');
          if (bad) { res.statusCode = 400; res.end(bad); return; }

          //Never scaffold into a folder that already exists. The Python guard checks the
          //same thing, but doing it here too means the UI gets a clean 409 to show
          //instead of a subprocess stderr dump — and the check is on the FOLDER, not on
          //map.json: a name that already names a directory would otherwise mix a new
          //world's tiles in with whatever was there.
          //`parent` lets the user create the world somewhere other than the projects
          //root. It must be an existing absolute directory; the world then registers
          //itself so its bare id still resolves.
          let parent = projectsRoot;
          if (body.parent !== undefined && body.parent !== null && body.parent !== '') {
            parent = path.resolve(String(body.parent));
            let ok = false;
            try { ok = (await fs.stat(parent)).isDirectory(); } catch (e) {}
            if (!path.isAbsolute(String(body.parent)) || !ok) {
              res.statusCode = 400;
              res.end('parent folder does not exist: ' + body.parent);
              return;
            }
          }
          const external = path.resolve(parent) !== path.resolve(projectsRoot);
          const dest = path.join(parent, name);
          const reg0 = await readRegistry();
          let exists = true;
          try { await fs.stat(dest); } catch (e) { exists = false; }
          //The id must also be free: a registered project elsewhere, or a folder of that
          //name in the projects root, would shadow or be shadowed by this one.
          const idTaken = Object.prototype.hasOwnProperty.call(reg0, name) ||
            (external && await fs.stat(path.join(projectsRoot, name)).then(() => true, () => false));
          if ((exists && body.overwrite !== true) || idTaken) {
            res.statusCode = 409;
            res.end(idTaken ? 'a project named "' + name + '" already exists — pick another name'
                            : 'a folder named "' + name + '" already exists in ' + parent +
                              ' — pick another name');
            return;
          }

          const args = [
            '--name', name,
            '--out', dest,
            '--size', String(size),
            '--depth', String(depth),
            '--envelope', String(encLo), String(encHi),
            '--base-height', String(baseH),
          ];
          if (seaLevel !== null) args.push('--sea-level', String(seaLevel));
          //`overwrite` is the only way to reuse a folder, and it is explicit. The old
          //`force` passthrough made destroying an existing world a one-key difference
          //from creating a new one.
          if (body.overwrite === true) args.push('--force');

          const {spawn} = await import('node:child_process');
          const script = path.resolve(projectRoot, 'src/python/new-world.sh');
          const child = spawn('bash', [script, ...args], {cwd: projectRoot});
          let out = '', errOut = '';
          child.stdout.on('data', (d) => { out += d; });
          child.stderr.on('data', (d) => { errOut += d; });
          const code = await new Promise((resolve) => child.on('close', resolve));
          if (code !== 0) {
            res.statusCode = 500;
            res.end((errOut || out || 'new-world.sh failed').trim());
            return;
          }
          if (external) {
            const reg = await readRegistry();
            reg[name] = dest;
            await writeRegistry(reg);
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          //`path` is the project ID (what ?project= and the sanitizer want), `dir` the
          //absolute folder for anything that wants to show the user where it landed.
          res.end(JSON.stringify({ok: true, path: name, dir: dest, log: out.trim()}));
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.message || err));
        }
      });
    }
  };
}

//Serve the sibling echo-engine repo's files at /echo-engine/* so the editor can load the
//REAL runtime spatializer for listen-here audition (listener = editor camera). Source files,
//not the dist concat — during co-development the editor should always hear current echo src.
//Read-only GETs with the same traversal guard as the write API; dev-server-only (an Electron
//build would vendor echo-engine properly).
const echoRoot = path.resolve(projectRoot, '../echo-engine');
const ECHO_MIME = { '.js': 'text/javascript', '.json': 'application/json', '.map': 'application/json' };
function echoEnginePlugin() {
  return {
    name: 'a-land-echo-engine',
    configureServer(server) {
      server.middlewares.use('/echo-engine', async (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const rel = decodeURIComponent((req.url || '').split('?')[0]).replace(/^\/+/, '');
          const target = resolveWithin(echoRoot, rel);
          if (!target) {
            res.statusCode = 403;
            res.end('path traversal blocked');
            return;
          }
          const data = await fs.readFile(target);
          res.statusCode = 200;
          res.setHeader('Content-Type', ECHO_MIME[path.extname(target)] || 'application/octet-stream');
          res.end(data);
        } catch (err) {
          res.statusCode = (err && err.code === 'ENOENT') ? 404 : 500;
          res.end(String(err && err.message || err));
        }
      });
    }
  };
}

//DEV-ONLY relay for live audio streams, so internet radio can be AUDITIONED in the editor.
//
//Web Audio cannot touch a cross-origin stream that doesn't send Access-Control-Allow-Origin:
//the element plays but the graph renders silence ("tainted"). Almost no public radio station
//sends CORS headers — OCRemix/Rainwave, for one, sends none — so without this, pointing an
//emitter at a station would be silent for a reason nothing on screen explains.
//
//This relays the bytes and adds the header. Two things it deliberately is NOT:
//  · It is not a shipping solution. A COMPILED build has no vite server, so a stream that
//    lacks CORS will still be silent in the game. `corsOk` below is what the editor uses to
//    tell you that up front rather than letting you discover it after export.
//  · It is not general-purpose. http/https only, and it never follows the request anywhere
//    but the URL you asked for — this is a local dev server, but an unrestricted relay is
//    still not something to leave lying around.
function streamProxyPlugin() {
  return {
    name: 'a-land-stream-proxy',
    configureServer(server) {
      server.middlewares.use('/stream-proxy', async (req, res) => {
        const q = new URL(req.url || '', 'http://localhost').searchParams;
        const raw = q.get('url') || '';
        let target;
        try { target = new URL(raw); } catch { res.statusCode = 400; return res.end('bad url'); }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') {
          res.statusCode = 400; return res.end('only http/https');
        }
        //HEAD is used by the editor's "will this work when shipped?" check: we report the
        //UPSTREAM's CORS state rather than our own, since ours is the thing being faked.
        const probeOnly = req.method === 'HEAD';
        try {
          const upstream = await fetch(target.href, { headers: { 'Origin': 'http://localhost' } });
          const corsOk = !!upstream.headers.get('access-control-allow-origin');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('X-Upstream-Cors', corsOk ? '1' : '0');
          res.setHeader('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
          if (probeOnly) { res.statusCode = upstream.ok ? 200 : upstream.status; return res.end(); }
          if (!upstream.ok || !upstream.body) { res.statusCode = upstream.status || 502; return res.end('upstream error'); }
          res.statusCode = 200;
          //Pipe the live body through. A radio stream never ends, so this stays open until
          //the client disconnects — which is exactly what we want.
          const reader = upstream.body.getReader();
          req.on('close', () => { try { reader.cancel(); } catch {} });
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.write(Buffer.from(value))) {
              await new Promise((r) => res.once('drain', r));
            }
          }
          res.end();
        } catch (err) {
          if (!res.headersSent) res.statusCode = 502;
          res.end(String((err && err.message) || err));
        }
      });
    }
  };
}

export default defineConfig({
  root: projectRoot,
  publicDir: false,
  appType: 'mpa',
  plugins: [editorApiPlugin(), echoEnginePlugin(), streamProxyPlugin()],
  server: {
    port: 5173,
    open: '/editor/',
    fs: {
      //Allow serving from project root; deny secrets.
      allow: [projectRoot],
      deny: ['.env', '.env.*', 'node_modules/.cache']
    }
  }
});
