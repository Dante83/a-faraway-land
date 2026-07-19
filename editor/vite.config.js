import { defineConfig } from 'vite';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

//Serve the entire project root so editor/index.html can <script>-include
///dist/a-land.v0.1.0.js and load /examples/test-world/map.json by absolute
//path. Same files the hello-world example uses; the editor dogfoods the
//runtime instead of running a separate three.js viewport.
//
//appType: 'mpa' lets Vite serve any index.html it finds in subdirectories
//(/editor/index.html resolves naturally without /editor/ rewrite tricks).

//Tiny editor-API plugin. The editor POSTs base64 PNGs here; the dev server
//writes them under the project root using Node fs. This is the cross-browser
//replacement for the File System Access API (which Firefox doesn't ship).
//Same shape we'll port to Electron IPC in Phase F.
//
//Security: path-traversal guard ensures writes stay under projectRoot. Bound
//to the dev server only — there's no exposure when the editor is later
//bundled into an Electron app (Vite isn't running there).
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
          const target = path.resolve(projectRoot, body.path);
          const rel = path.relative(projectRoot, target);
          if (rel.startsWith('..') || path.isAbsolute(rel)) {
            res.statusCode = 403;
            res.end('path traversal blocked');
            return;
          }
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

      //List every world under examples/ — a dir is a project iff it holds a map.json.
      //The Start Page's recents list was localStorage-only, so it could offer projects
      //that no longer existed and miss ones created outside the editor. This is the
      //ground truth.
      server.middlewares.use('/editor-api/list-projects', async (req, res, next) => {
        if (req.method !== 'GET') return next();
        try {
          const examplesDir = path.resolve(projectRoot, 'examples');
          const entries = await fs.readdir(examplesDir, {withFileTypes: true});
          const out = [];
          for (const e of entries) {
            if (!e.isDirectory()) continue;
            const mapPath = path.join(examplesDir, e.name, 'map.json');
            try {
              const raw = await fs.readFile(mapPath, 'utf8');
              const map = JSON.parse(raw);
              const st = await fs.stat(mapPath);
              const b = map.bounds || {};
              out.push({
                name: e.name,
                path: 'examples/' + e.name,
                size: b.size || null,
                heightEncoding: b.heightEncoding || b.verticalRange || null,
                baseHeight: (b.baseHeight == null ? null : b.baseHeight),
                schema: map.version || null,
                modified: st.mtimeMs,
              });
            } catch (e2) { /* not a project (no/!parseable map.json) — skip */ }
          }
          out.sort((a, b) => b.modified - a.modified);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, projects: out}));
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
          if (bad) { res.statusCode = 400; res.end(bad); return; }

          const args = [
            '--name', name,
            '--size', String(size),
            '--depth', String(depth),
            '--envelope', String(encLo), String(encHi),
            '--base-height', String(baseH),
          ];
          if (body.force) args.push('--force');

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
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ok: true, path: 'examples/' + name, log: out.trim()}));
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
          const rel = decodeURIComponent((req.url || '').split('?')[0]);
          const target = path.resolve(echoRoot, '.' + rel);
          if (path.relative(echoRoot, target).startsWith('..')) {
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

export default defineConfig({
  root: projectRoot,
  publicDir: false,
  appType: 'mpa',
  plugins: [editorApiPlugin(), echoEnginePlugin()],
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
