//terrain-links.js — the terrain's real programs compile, link and draw (headless Chromium).
//
//A change to the terrain GLSL (here: the integer hexHash22) is only safe if every program three builds from it
//links on a real WebGL2 context: TerrainMaterial makes several from one .frag (lit, shadow caster, surface
//capture), and a program that fails to link draws nothing and says nothing. This loads the runtime exactly as
//examples/hello-world does (its own <script> list, straight from src/), draws the baked test world, and checks:
//no shader compile/link error was logged, every compiled program reports LINK_STATUS, the terrain programs are
//among them, and the terrain actually covers the view.
//Needs the test world (src/python/bake-test-world.sh, into the git-ignored examples/test-world/) and A-Frame
//(AFRAME_DIST=/path/aframe.min.js, else the CDN hello-world uses).
//  node tests/test-drawn-surface/terrain-links.js
const fs = require('fs'), path = require('path'), http = require('http');
const { execSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const { chromium } = (() => { try{ return require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }catch(_){ return require('playwright'); } })();
if(!fs.existsSync(path.join(ROOT, 'examples/test-world/map.json'))){ console.log('SKIP: no test world (run src/python/bake-test-world.sh)'); process.exit(0); }
const AFRAME = process.env.AFRAME_DIST || null;

//hello-world's runtime: every script it loads from src/, in its order
const hello = fs.readFileSync(path.join(ROOT, 'examples/hello-world/index.html'), 'utf8');
const scripts = [...hello.matchAll(/<script src="(\.\.\/\.\.\/src\/js\/[^"]+)"><\/script>/g)].map((m) => m[1]);
const page = `<!DOCTYPE html><html><head><meta charset="utf-8">
<script src="${AFRAME ? '/_aframe.js' : 'https://aframe.io/releases/1.8.0/aframe.min.js'}"></script>
${scripts.map((s) => '<script src="' + s + '"></script>').join('\n')}
<script>
  window.__errors = [];
  ['error', 'warn'].forEach(function(k){ var o = console[k]; console[k] = function(){
    var t = Array.prototype.join.call(arguments, ' ');
    if(/Shader Error|Program Info Log|VALIDATE_STATUS|could not compile|linking|ERROR: \\d/i.test(t)){ window.__errors.push(t.slice(0, 600)); }
    return o.apply(console, arguments); }; });
</script></head>
<body style="margin:0"><a-scene embedded style="width:480px;height:320px" light="defaultLightsEnabled: false" vr-mode-ui="enabled: false"
  renderer="antialias: false; toneMapping: ACESFilmic" background="color: #ff00ff">
  <a-entity light="type: directional; intensity: 2" position="300 400 200"></a-entity>
  <a-entity light="type: ambient; intensity: 0.5"></a-entity>
  <a-land-terrain src="../test-world/map.json" patch-resolution="16"></a-land-terrain>
  <a-entity id="cam" camera position="500 160 500" rotation="-35 45 0"></a-entity>
</a-scene></body></html>`;

const types = { '.js': 'text/javascript', '.json': 'application/json', '.html': 'text/html', '.png': 'image/png', '.wasm': 'application/wasm' };
const srv = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  if(u === '/examples/hello-world/_links.html'){ res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); return; }
  const f = u === '/_aframe.js' ? AFRAME : path.join(ROOT, u);
  fs.readFile(f, (e, d) => { if(e){ res.writeHead(404); res.end(); } else { res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); res.end(d); } });
});

(async () => {
  await new Promise((r) => srv.listen(0, r));
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const p = await b.newPage({ viewport: { width: 480, height: 320 } });
  const pageErrors = [];
  p.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 300)));
  await p.goto(`http://localhost:${srv.address().port}/examples/hello-world/_links.html`);
  await p.waitForFunction(() => window.AFRAME && document.querySelector('a-scene').hasLoaded, null, { timeout: 60000 });
  //three compiles lazily: wait until the terrain has drawn and its programs exist, then a little longer for the
  //caster / capture twins
  const t0 = Date.now();
  let r = null;
  while(Date.now() - t0 < 120000){
    r = await p.evaluate(() => {
      const sc = document.querySelector('a-scene'), ren = sc.renderer, gl = ren.getContext();
      const progs = ren.info.programs || [];
      const terrain = progs.filter((q) => /terrain|aland/i.test((q.name || '') + ' ' + (q.cacheKey || '').slice(0, 2000)));
      const unlinked = progs.filter((q) => q.program && !gl.getProgramParameter(q.program, gl.LINK_STATUS)).map((q) => q.name || q.type);
      return { n: progs.length, terrain: terrain.length, unlinked, errors: window.__errors.slice() };
    });
    if(process.env.VERBOSE){ console.log('  ' + Math.round((Date.now() - t0) / 1000) + ' s: ' + r.n + ' programs, ' + r.terrain + ' terrain'); }
    if(r.terrain > 0 && Date.now() - t0 > 15000){ break; }
    await new Promise((res) => setTimeout(res, 1000));
  }
  //how much of the view is terrain (anything but the magenta background): read straight off the canvas after a
  //render (a page screenshot waits on a software-rendered frame and times out)
  const cover = await p.evaluate(() => {
    const sc = document.querySelector('a-scene'), ren = sc.renderer, gl = ren.getContext();
    sc.renderer.setAnimationLoop(null);
    ren.render(sc.object3D, sc.camera);
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, d = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, d);
    let bg = 0;
    for(let i = 0; i < d.length; i += 4){ if(d[i] > 200 && d[i + 1] < 60 && d[i + 2] > 200){ bg++; } }
    return 1 - bg / (w * h);
  });
  await b.close(); srv.close();

  let failed = false;
  const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if(!c){ failed = true; } };
  ok(r && r.errors.length === 0, 'no shader compile / link error logged' + (r && r.errors.length ? ':\n  ' + r.errors.join('\n  ') : ''));
  ok(r && r.unlinked.length === 0, 'every compiled program links (' + (r ? r.n : 0) + ' programs' + (r && r.unlinked.length ? '; NOT linked: ' + r.unlinked.join(', ') : '') + ')');
  ok(r && r.terrain > 0, 'the terrain programs are among them (' + (r ? r.terrain : 0) + ')');
  ok(cover > 0.3, 'the terrain draws (' + Math.round(cover * 100) + ' % of the view)');
  ok(pageErrors.length === 0, 'no page errors' + (pageErrors.length ? ': ' + pageErrors.join(' | ') : ''));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
