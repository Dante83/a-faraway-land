//common.js — shared harness for the .aland project-file checks.
//
//THE INVARIANT UNDER TEST: there are two path spaces and they are not the same.
//
//  projectUrl(rel)  → what you FETCH   ('/examples/my-world/map.json')
//  projectPath(rel) → what you WRITE   ('examples/my-world/map.json', the POST body)
//
//They differ only by a leading slash while projects still live in the repo, which is
//exactly why four call sites derived one from the other with `.replace(/^\//, '')`.
//Once projects move out to their own root the fetch URL becomes a mount point and the
//write path stays filesystem-relative, so that shortcut aims writes at the wrong place
//— and the write endpoint's traversal guard turns it into a 403 that every one of those
//callers swallows into a console.error. The bug would present as "Project Properties
//saved but reverted on reload", which points nowhere near the real cause.
//
//project.js is browser-only (an IIFE hanging things off window), so it is evaluated in
//a fresh vm context per case rather than required — the module resolves its project id
//ONCE at load from ?project=, and each case needs a different one.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const PROJECT_JS = fs.readFileSync(path.resolve(ROOT, 'editor/src/project.js'), 'utf8');

//Load project.js as if the page had been opened at ?project=<qs>. Returns the
//populated window.ALandEditor. `quiet` swallows the deliberate console.warn that
//sanitize() emits on rejection, so the rejection cases don't drown the output.
function load(qs, quiet){
  const store = {};
  const window = {
    location: { search: qs || '', pathname: '/editor/', href: '' },
    sessionStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; }
    }
  };
  const sandboxConsole = quiet ? { warn(){}, info(){}, error(){}, log(){} } : console;
  vm.runInNewContext(PROJECT_JS, { window, URLSearchParams, console: sandboxConsole });
  const B = window.ALandEditor;
  B._window = window;   //so tests can inspect the openProject navigation
  return B;
}

//--- manifest harness -------------------------------------------------------
//project-file.js on top of project.js, over a fake disk. `disk` maps a WRITE path
//('examples/test-world/test-world.aland') to its string contents; fetches are served
//from it by translating the URL back through the same prefix, so a test that gets the
//two path spaces backwards fails here rather than silently passing.
const PROJECT_FILE_JS = fs.readFileSync(path.resolve(ROOT, 'editor/src/project-file.js'), 'utf8');

function loadWithManifest(opts){
  opts = opts || {};
  const disk = Object.assign({}, opts.disk);
  const local = Object.assign({}, opts.localStorage);
  const writes = [];
  const store = {};
  const window = {
    location: { search: opts.search || '', pathname: '/editor/', href: '' },
    sessionStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; }
    },
    localStorage: {
      getItem: (k) => (k in local ? local[k] : null),
      setItem: (k, v) => { local[k] = String(v); },
      removeItem: (k) => { delete local[k]; }
    }
  };
  //Serve GETs out of the fake disk, which is keyed by WRITE path. The translation goes
  //through the real writePathFromUrl, so the harness cannot paper over a divergence
  //between the two spaces — if projectUrl and projectPath stop agreeing about which
  //file they name, these fetches 404 exactly as the browser's would.
  let translate = (u) => String(u).replace(/^\/+/, '');
  const fetchImpl = (url) => {
    const p = translate(url);
    if(p == null || !(p in disk)) return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') });
    const body = disk[p];
    return Promise.resolve({
      ok: true, status: 200,
      text: () => Promise.resolve(body),
      json: () => Promise.resolve(JSON.parse(body))
    });
  };
  const sandboxConsole = opts.quiet ? { warn(){}, info(){}, error(){}, log(){} } : console;
  const ctx = { window, URLSearchParams, console: sandboxConsole, fetch: fetchImpl, Date, JSON, Object, Array, Promise, Error, isFinite };
  vm.runInNewContext(PROJECT_JS, ctx);
  vm.runInNewContext(PROJECT_FILE_JS, ctx);
  const B = window.ALandEditor;
  translate = (u) => B.writePathFromUrl(u);
  //save.js supplies these in the browser; here they record to the fake disk.
  B._jsonToBase64 = (o) => JSON.stringify(o, null, 2);
  B._postFile = (p, body) => { writes.push(p); disk[p] = body; return Promise.resolve(); };
  B._window = window;
  B._disk = disk;
  B._writes = writes;
  B._localStorage = local;
  return B;
}

let failures = 0;
function check(ok, msg){
  console.log((ok ? '[ ok ] ' : '[FAIL] ') + msg);
  if(!ok) failures++;
}
function eq(actual, expected, msg){
  const ok = actual === expected;
  check(ok, msg + (ok ? '' : ` (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`));
}
function finish(){
  if(failures){ console.log(`\n${failures} check(s) FAILED`); process.exit(1); }
  console.log('\nall checks passed');
}

module.exports = { ROOT, load, loadWithManifest, check, eq, finish };
