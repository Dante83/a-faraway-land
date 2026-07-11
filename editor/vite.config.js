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
