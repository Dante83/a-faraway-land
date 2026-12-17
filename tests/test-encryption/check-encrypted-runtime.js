//check-encrypted-runtime.js — an encrypted build's objects, loaded by the real runtime in Chromium AND
//Firefox (A-Frame's THREE, GLTFLoader + KTX2Loader + the vendored transcoder).
//
//The KTX2 fixture GLB (tests/test-ktx2/glb-fixture.mjs) goes through the size pass, then through
//Compile Land's encryption (editor/scripts/asset-crypto.mjs), and the page loads it:
//  · ObjectScene._loadGltf with the asset's key: the same model as the plain build — same meshes,
//    same vertices, GPU-compressed textures — and never without the key
//  · the -fallback.glb (transcoder unreachable) decrypts too
//  · Materials-tab maps: an encrypted .ktx2 transcodes from the decrypted buffer; an encrypted PNG
//    decodes through a blob: URL that is revoked once the image has loaded, keeping flipY
//  · a wrong key: the model is skipped and the texture reported missing, no page error
//  · ObjectScene._render with objects.json `crypto.keys`: the asset reaches the instancer
//
//  AFRAME_DIST=/path/aframe.min.js node tests/test-encryption/check-encrypted-runtime.js
//Needs ffmpeg and a KTX2 encoder; SKIPs without them.
const fs = require('fs'), path = require('path'), http = require('http'), os = require('os');
const { execSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const PW = (() => { try{ return require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }catch(_){ return require('playwright'); } })();

(async () => {
  const K = await import(path.join(ROOT, 'editor/scripts/bake-ktx2.mjs'));
  const O = await import(path.join(ROOT, 'editor/optimize-dist.mjs'));
  const AC = await import(path.join(ROOT, 'editor/scripts/asset-crypto.mjs'));
  const { buildFixture } = await import(path.join(ROOT, 'tests/test-ktx2/glb-fixture.mjs'));
  if(!(await K.probe()).length){ console.log('SKIP: no KTX2 encoder installed'); process.exit(0); }
  const AFRAME = process.env.AFRAME_DIST || null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aland-encrt-'));
  const fx = buildFixture(path.join(tmp, 'src'), K);
  const plain = path.join(tmp, 'plain'), enc = path.join(tmp, 'enc');
  const cache = path.join(tmp, 'cache');
  const r = await O.optimizeAsset({ kind: 'glb', src: fx.glb, dest: path.join(plain, 'objects/tree/lod0.glb'), cacheDir: cache, opts: { maxTex: 1024, ktx2Mode: 'quality' } });
  await O.optimizeAsset({ kind: 'texture', src: fx.files.orm, dest: path.join(plain, 'objects/textures/orm.png'), cacheDir: cache, opts: { map: 'orm' } });
  fs.copyFileSync(fx.files.orm, path.join(plain, 'objects/textures/loose.png'));     //a map with no .ktx2
  if(!r.ktx2 || !r.ktx2.converted){ console.log('FAIL: the size pass did not produce the KTX2 GLB: ' + JSON.stringify(r.ktx2)); process.exit(1); }
  fs.cpSync(plain, enc, { recursive: true });

  //Compile Land's pass, as the dev server runs it.
  const master = AC.newMasterKey();
  const rels = ['objects/tree/lod0.glb', 'objects/tree/lod0-fallback.glb', 'objects/textures/orm.png', 'objects/textures/orm.png.ktx2', 'objects/textures/loose.png'];
  const res = await AC.encryptFiles(master, rels.map((rel) => ({ abs: path.join(enc, rel), rel, id: AC.keyIdFor(rel) })));
  const keys = {};
  rels.forEach((rel) => { const id = AC.keyIdFor(rel); keys[id] = AC.deriveKey(master, id).toString('base64'); });
  const allEnc = rels.every((rel) => AC.isEncrypted(fs.readFileSync(path.join(enc, rel))));
  const SCRIPTS = ['src/js/runtime/shading/MaterialKTX2.js', 'src/js/vendor/meshopt-decoder.js', 'src/js/runtime/objects/AssetCrypto.js',
                   'src/js/runtime/objects/ObjectLibrary.js', 'src/js/runtime/objects/ObjectInstancer.js', 'src/js/runtime/objects/ObjectScene.js'];
  const PAGE = `<!doctype html><script src="${AFRAME ? '/_af.js' : 'https://aframe.io/releases/1.8.0/aframe.min.js'}"></script>
<script>window.ALand = { core: {}, runtime: {} };</script>
${SCRIPTS.map((s) => `<script src="/${s}"></script>`).join('\n')}`;
  const MIME = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.png': 'image/png', '.glb': 'model/gltf-binary', '.ktx2': 'image/ktx2' };
  const server = http.createServer((q, res) => {
    const u = decodeURIComponent(new URL(q.url, 'http://x').pathname);
    if(u === '/'){ res.setHeader('Content-Type', 'text/html'); return res.end(PAGE); }
    const f = u === '/_af.js' ? AFRAME : u.startsWith('/plain/') ? path.join(plain, u.slice(7)) : u.startsWith('/enc/') ? path.join(enc, u.slice(5)) : path.join(ROOT, u);
    if(!f || !fs.existsSync(f)){ res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', MIME[path.extname(f)] || 'application/octet-stream'); res.end(fs.readFileSync(f));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  let failed = false;
  const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if(!c) failed = true; };
  ok(allEnc && Object.keys(res.files).length === rels.length, 'the compile pass encrypted all ' + rels.length + ' object files');

  for(const engine of ['chromium', 'firefox']){
    console.log('--- ' + engine);
    let b;
    try {
      b = await PW[engine].launch(engine === 'chromium' ? { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] }
                                                       : { firefoxUserPrefs: { 'webgl.force-enabled': true } });
    } catch(e){ console.log('SKIP ' + engine + ': ' + String(e.message).split('\n')[0]); continue; }
    const page = await b.newPage();
    const errs = []; page.on('pageerror', (e) => errs.push(e.message));
    const logs = []; page.on('console', (m) => logs.push(m.text()));
    await page.goto(base);
    const out = await page.evaluate(async (keys) => {
      const o = { secure: window.isSecureContext };
      const renderer = new THREE.WebGLRenderer({ canvas: document.createElement('canvas') });
      const director = { sceneEl: { renderer } };
      const OS = ALand.runtime.ObjectScene, OL = ALand.runtime.ObjectLibrary;
      const sig = (g) => { const s = []; if(!g) return null;
        g.scene.traverse((m) => { if(m.isMesh) s.push(m.material.name + ':' + m.geometry.attributes.position.count + ':' +
          Array.from(m.geometry.attributes.position.array.slice(0, 6)).map((v) => v.toFixed(4)).join(',') + ':' + !!(m.material.map && m.material.map.isCompressedTexture)); });
        return s.sort().join('|'); };
      const t0 = performance.now();
      const e = await OS._loadGltf('/enc/objects/tree/lod0.glb', director, '/enc/objects/tree/lod0-fallback.glb', keys['tree']);
      o.encMs = performance.now() - t0;
      const p = await OS._loadGltf('/plain/objects/tree/lod0.glb', director, '/plain/objects/tree/lod0-fallback.glb');
      o.enc = sig(e); o.plain = sig(p);
      o.noKey = await OS._loadGltf('/enc/objects/tree/lod0.glb', director, null, null);
      o.noKey = o.noKey === null;
      o.wrongKey = (await OS._loadGltf('/enc/objects/tree/lod0.glb', director, null, keys['tex:orm.png'])) === null;
      //Materials-tab maps, decrypted: the .ktx2 one and the loose PNG (blob: URL, revoked after).
      const created = [], revoked = [];
      const cO = URL.createObjectURL, rO = URL.revokeObjectURL;
      URL.createObjectURL = (x) => { const u = cO.call(URL, x); created.push(u); return u; };
      URL.revokeObjectURL = (u) => { revoked.push(u); return rO.call(URL, u); };
      const K2 = ALand.runtime.ktx2Loader(renderer);
      const tex = await new Promise((done) => OL.loadMaterialTextures(['orm.png', 'loose.png'], (n) => '/enc/objects/textures/' + n,
        { ktx2: { 'orm.png': true }, ktx2Loader: K2, keyFor: (n) => keys['tex:' + n] || null }, done));
      URL.createObjectURL = cO; URL.revokeObjectURL = rO;
      o.tex = { ktx2: !!(tex['orm.png'] && tex['orm.png'].isCompressedTexture), loose: !!(tex['loose.png'] && tex['loose.png'].image && tex['loose.png'].image.width),
                looseFlipY: tex['loose.png'] && tex['loose.png'].flipY, created: created.length, revoked: created.every((u) => revoked.indexOf(u) >= 0) };
      const bad = await new Promise((done) => OL.loadMaterialTextures(['loose.png'], (n) => '/enc/objects/textures/' + n,
        { keyFor: () => keys['tree'] }, done));
      o.badTexMissing = !bad['loose.png'];
      //The fallback, decrypted: the transcoder made unreachable for a fresh loader.
      //The whole manifest path: objects.json `crypto.keys` → _render → the instancer.
      const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(60, 1, 0.1, 5000);
      const dir2 = { sceneEl: { renderer, object3D: scene, camera }, camera, parentObject3D: scene, getHeightAt: () => 0,
                     invalidateSunShadows(){}, invalidateSunShadowMaps(){}, invalidateSunShadowObjects(){} };
      const inst = dir2._objectInstancer = new ALand.runtime.ObjectInstancer(dir2);
      inst.setDrawDistance(400, 500);
      camera.position.set(0, 1, 10); camera.lookAt(0, 1, 0); camera.updateMatrixWorld();
      const doc = { kind: 'aland-objects-scene', version: 1,
        assets: [{ id: 'tree', url: 'objects/tree/lod0.glb', fallback: 'objects/tree/lod0-fallback.glb', config: {}, size: { x: 3, y: 1, z: 1 } }],
        layers: [{ id: 'L', instances: [{ id: 'i1', assetId: 'tree', x: 0, z: 0 }] }],
        crypto: { v: 1, alg: 'A256GCM', keys: { tree: keys['tree'] } } };
      o.report = await OS._render(dir2, '/enc/map.json', doc);
      for(let i = 0; i < 60 && !inst._byAsset.tree; i++) await new Promise((r) => setTimeout(r, 50));
      o.rendered = !!inst._byAsset.tree;
      o.glErr = renderer.getContext().getError();
      return o;
    }, keys);
    ok(out.secure, 'http://127.0.0.1 is a secure context (crypto.subtle is there)');
    ok(out.enc && out.enc === out.plain, 'the encrypted model loads identical to the plain build (' + (out.enc || '').split('|').length + ' meshes, compressed textures) in ' + out.encMs.toFixed(0) + ' ms');
    ok(out.noKey, 'without its key the encrypted file does not load (and nothing throws)');
    ok(out.wrongKey, 'with another asset\'s key it does not load either');
    ok(out.tex.ktx2, 'an encrypted Materials-tab .ktx2 transcodes from the decrypted buffer');
    ok(out.tex.loose && out.tex.looseFlipY === true, 'an encrypted PNG map decodes, with flipY as an unencrypted build has it');
    ok(out.tex.created === 1 && out.tex.revoked, 'its blob: URL lives only for the decode (created ' + out.tex.created + ', revoked)');
    ok(out.badTexMissing && logs.some((l) => /could not decrypt object texture loose\.png/.test(l)), 'a map with the wrong key is reported missing, not thrown');
    ok(out.rendered, 'ObjectScene._render reads the key from objects.json and the asset reaches the instancer');
    ok(out.glErr === 0 && !errs.length, 'no WebGL or page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));

    //The -fallback.glb, encrypted: a page whose transcoder cannot load.
    const p2 = await b.newPage();
    await p2.goto(base);
    const r2 = await p2.evaluate(async (key) => {
      ALand.runtime.MaterialKTX2.TRANSCODER_DIR = new URL('/nowhere/', location.href).href;
      const renderer = new THREE.WebGLRenderer({ canvas: document.createElement('canvas') });
      const g = await ALand.runtime.ObjectScene._loadGltf('/enc/objects/tree/lod0.glb', { sceneEl: { renderer } }, '/enc/objects/tree/lod0-fallback.glb', key);
      let m = null; if(g) g.scene.traverse((o) => { if(o.isMesh && o.material.name === 'stone') m = o.material; });
      return { loaded: !!g, plain: !!(m && m.map && !m.map.isCompressedTexture) };
    }, keys['tree']);
    ok(r2.loaded && r2.plain, 'with the transcoder unreachable, the encrypted -fallback.glb decrypts and loads');
    await b.close();
  }
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? '✗ check-encrypted-runtime: FAILED' : '✓ check-encrypted-runtime: all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
