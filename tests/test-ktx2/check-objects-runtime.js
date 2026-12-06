//check-objects-runtime.js — compressed OBJECT textures in a compiled world, on a real WebGL2 context.
//
//The fixture GLB (glb-fixture.mjs) goes through the size pass (editor/optimize-dist.mjs) and is
//loaded by ObjectScene's own loader (A-Frame's GLTFLoader + KTX2Loader, the vendored transcoder):
//  · its opaque textures arrive as CompressedTextures in the right colour space; the transparent
//    leaf stays an ordinary texture (cutout detection and foliage mips need its pixels)
//  · they sample like the -fallback.glb the build ships beside it (the same picture)
//  · a Materials-tab .ktx2 (stored bottom row first) samples like its PNG loaded with flipY
//  · a page whose transcoder cannot load gets the -fallback.glb instead: objects still render
//
//  AFRAME_DIST=/path/aframe.min.js node tests/test-ktx2/check-objects-runtime.js
//Needs ffmpeg and a KTX2 encoder; SKIPs without them.
const fs = require('fs'), path = require('path'), http = require('http'), os = require('os');
const { execSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const { chromium } = (() => { try{ return require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }catch(_){ return require('playwright'); } })();

(async () => {
  const K = await import(path.join(ROOT, 'editor/scripts/bake-ktx2.mjs'));
  const O = await import(path.join(ROOT, 'editor/optimize-dist.mjs'));
  const { buildFixture } = await import(path.join(__dirname, 'glb-fixture.mjs'));
  if(!(await K.probe()).length){ console.log('SKIP: no KTX2 encoder installed'); process.exit(0); }
  const AFRAME = process.env.AFRAME_DIST || null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aland-objrt-'));
  const fx = buildFixture(path.join(tmp, 'src'), K);
  const dist = path.join(tmp, 'dist');
  //The same model twice: at Best quality (UASTC) and at Balanced (ETC1S colour/surface, UASTC normals).
  const r = await O.optimizeAsset({ kind: 'glb', src: fx.glb, dest: path.join(dist, 'objects/tree/lod0.glb'), cacheDir: path.join(tmp, 'cache'), opts: { maxTex: 1024, ktx2Mode: 'quality' } });
  await O.optimizeAsset({ kind: 'glb', src: fx.glb, dest: path.join(dist, 'objects/bush/lod0.glb'), cacheDir: path.join(tmp, 'cache'), opts: { maxTex: 1024, ktx2Mode: 'balanced' } });
  await O.optimizeAsset({ kind: 'texture', src: fx.files.orm, dest: path.join(dist, 'objects/textures/orm.png'), cacheDir: path.join(tmp, 'cache'), opts: { map: 'orm' } });
  if(!r.ktx2 || r.ktx2.converted !== 4){ console.log('FAIL: the size pass did not produce the KTX2 GLB: ' + JSON.stringify(r.ktx2)); process.exit(1); }

  const MIME = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.png': 'image/png', '.glb': 'model/gltf-binary', '.ktx2': 'image/ktx2' };
  const PAGE = `<!doctype html><script src="${AFRAME ? '/_af.js' : 'https://aframe.io/releases/1.8.0/aframe.min.js'}"></script>
<script>window.ALand = { core: {}, runtime: {} };</script>
<script src="/src/js/runtime/shading/MaterialKTX2.js"></script>
<script src="/src/js/vendor/meshopt-decoder.js"></script>
<script src="/src/js/runtime/objects/ObjectLibrary.js"></script>
<script src="/src/js/runtime/objects/ObjectScene.js"></script>`;
  const server = http.createServer((q, res) => {
    const u = decodeURIComponent(new URL(q.url, 'http://x').pathname);
    if(u === '/'){ res.setHeader('Content-Type', 'text/html'); return res.end(PAGE); }
    const f = u === '/_af.js' ? AFRAME : u.startsWith('/t/') ? path.join(dist, u.slice(3)) : path.join(ROOT, u);
    if(!f || !fs.existsSync(f)){ res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', MIME[path.extname(f)] || 'application/octet-stream'); res.end(fs.readFileSync(f));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  let failed = false;
  const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if(!c) failed = true; };

  //--- the normal case -----------------------------------------------------------------------------
  const page = await b.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(base);
  const res = await page.evaluate(async () => {
    const S = 128, renderer = new THREE.WebGLRenderer({ canvas: document.createElement('canvas') });
    const director = { sceneEl: { renderer } };
    const OS = ALand.runtime.ObjectScene;
    const ktx = await OS._loadGltf('/t/objects/tree/lod0.glb', director, '/t/objects/tree/lod0-fallback.glb');
    const fb = await OS._loadGltf('/t/objects/tree/lod0-fallback.glb', director);
    const mats = (g) => { const m = {}; g.scene.traverse((o) => { if(o.isMesh) m[o.material.name] = o.material; }); return m; };
    const K = mats(ktx), F = mats(fb);
    const scene = new THREE.Scene(), cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const sm = new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, uniforms: { t: { value: null } },
      vertexShader: 'out vec2 v; void main(){ v = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0., 1.); }',
      fragmentShader: 'uniform sampler2D t; in vec2 v; out vec4 o; void main(){ o = textureLod(t, v, 0.0); }' });
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), sm));
    const rt = new THREE.WebGLRenderTarget(S, S, { type: THREE.FloatType });
    const grab = (tex) => { sm.uniforms.t.value = tex; renderer.setRenderTarget(rt); renderer.render(scene, cam); renderer.setRenderTarget(null);
      const px = new Float32Array(S * S * 4); renderer.readRenderTargetPixels(rt, 0, 0, S, S, px); return px; };
    const toS = (v) => v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
    const psnr = (a, c, srgb) => { let se = 0, n = 0; for(let i = 0; i < S * S; i++) for(let ch = 0; ch < 3; ch++){ const x = srgb ? toS(a[i*4+ch]) : a[i*4+ch], y = srgb ? toS(c[i*4+ch]) : c[i*4+ch]; se += (x - y) ** 2; n++; } return se ? 10 * Math.log10(n / se) : 99; };
    const out = {
      compressed: { stone: !!K.stone.map.isCompressedTexture, stoneNormal: !!K.stone.normalMap.isCompressedTexture,
                    leaf: !!K.leaf.map.isCompressedTexture, metalOrm: !!K.metal.roughnessMap.isCompressedTexture },
      cs: { map: K.stone.map.colorSpace, normal: K.stone.normalMap.colorSpace, fbMap: F.stone.map.colorSpace },
      fallbackPlain: !F.stone.map.isCompressedTexture,
      leafAlpha: K.leaf.alphaTest || K.leaf.transparent || null,
      psnr: { albedo: psnr(grab(K.stone.map), grab(F.stone.map), true), normal: psnr(grab(K.stone.normalMap), grab(F.stone.normalMap), false),
              orm: psnr(grab(K.metal.roughnessMap), grab(F.metal.roughnessMap), false) }
    };
    //Materials-tab map: the PNG as the runtime loads it (TextureLoader, flipY) vs its .ktx2.
    const load = (L, u) => new Promise((ok, no) => L.load(u, ok, undefined, no));
    const png = await load(new THREE.TextureLoader(), '/t/objects/textures/orm.png');
    const k2 = await load(new THREE.KTX2Loader().setTranscoderPath(ALand.runtime.MaterialKTX2._vendorDir).detectSupport(renderer), '/t/objects/textures/orm.png.ktx2');
    out.loose = { compressed: !!k2.isCompressedTexture, psnr: psnr(grab(png), grab(k2), false) };
    const flipped = new THREE.Texture(png.image); flipped.flipY = false; flipped.needsUpdate = true;
    out.loose.psnrIfNotFlipped = psnr(grab(flipped), grab(k2), false);
    //Balanced: the colour map is ETC1S (softer by design), the normal map still UASTC.
    const bal = await OS._loadGltf('/t/objects/bush/lod0.glb', director, '/t/objects/bush/lod0-fallback.glb');
    const BL = mats(bal), BF = mats(await OS._loadGltf('/t/objects/bush/lod0-fallback.glb', director));
    out.balanced = { compressed: !!BL.stone.map.isCompressedTexture, albedo: psnr(grab(BL.stone.map), grab(BF.stone.map), true),
                     normal: psnr(grab(BL.stone.normalMap), grab(BF.stone.normalMap), false) };
    out.glErr = renderer.getContext().getError();
    out.format = K.stone.map.format;
    return out;
  });
  console.log('    ' + JSON.stringify(res.psnr) + ' · loose ' + JSON.stringify(res.loose) + ' · format ' + res.format);
  ok(res.compressed.stone && res.compressed.stoneNormal && res.compressed.metalOrm, 'the opaque textures load as GPU-compressed textures');
  ok(!res.compressed.leaf, 'the transparent leaf stays an ordinary texture (its pixels decide the cutout)');
  ok(res.cs.map === 'srgb' && res.cs.normal !== 'srgb' && res.cs.fbMap === 'srgb', 'base colour samples as sRGB, the normal map as data — as in the fallback');
  ok(res.fallbackPlain, 'the -fallback.glb is ordinary textures');
  ok(res.psnr.albedo > 30 && res.psnr.normal > 30 && res.psnr.orm > 30, 'and the two sample the same picture (> 30 dB against the WebP fallback, itself lossy)');
  ok(res.balanced.compressed && res.balanced.albedo > 25 && res.balanced.normal > 40,
     'Balanced: ETC1S colour (' + res.balanced.albedo.toFixed(1) + ' dB on this hard-edged test pattern, its worst case), UASTC normals (' + res.balanced.normal.toFixed(1) + ' dB)');
  ok(res.loose.compressed && res.loose.psnr > 35, 'a Materials-tab .ktx2 samples like its PNG loaded with flipY (' + res.loose.psnr.toFixed(1) + ' dB)');
  ok(res.loose.psnrIfNotFlipped < 20, '...which it would not, were it stored the right way up (' + res.loose.psnrIfNotFlipped.toFixed(1) + ' dB) — the flip is real');
  ok(res.glErr === 0 && !errs.length, 'no WebGL or page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
  await page.close();

  //--- no transcoder: the fallback ------------------------------------------------------------------
  const p2 = await b.newPage();
  const logs = []; p2.on('console', (m) => logs.push(m.text()));
  await p2.goto(base);
  const r2 = await p2.evaluate(async () => {
    ALand.runtime.MaterialKTX2.TRANSCODER_DIR = new URL('/nowhere/', location.href).href;
    const renderer = new THREE.WebGLRenderer({ canvas: document.createElement('canvas') });
    const g = await ALand.runtime.ObjectScene._loadGltf('/t/objects/tree/lod0.glb', { sceneEl: { renderer } }, '/t/objects/tree/lod0-fallback.glb');
    let m = null; if(g) g.scene.traverse((o) => { if(o.isMesh && o.material.name === 'stone') m = o.material; });
    return { loaded: !!g, plain: !!(m && m.map && !m.map.isCompressedTexture) };
  });
  ok(r2.loaded && r2.plain, 'with the transcoder unreachable, the model still loads — from its -fallback.glb');
  ok(logs.some((l) => /uncompressed fallback/.test(l)), 'and says so in the console');
  if(!r2.loaded || !r2.plain) console.log('    ' + JSON.stringify(r2) + ' console: ' + logs.slice(-6).join(' | '));
  const r3 = await p2.evaluate(async () => {
    //The other safety net: a texture lost AFTER the transcoder loaded (this GPU's transcode failed).
    const OS = ALand.runtime.ObjectScene;
    const g = await OS._loadGltf('/t/objects/tree/lod0-fallback.glb', { sceneEl: { renderer: new THREE.WebGLRenderer({ canvas: document.createElement('canvas') }) } });
    const before = OS._missingMaps(g);
    g.scene.traverse((o) => { if(o.isMesh && o.material.name === 'stone') o.material.normalMap = null; });
    return { before, after: OS._missingMaps(g) };
  });
  ok(r3.before === 0 && r3.after === 1, 'a declared texture that did not arrive is noticed (' + r3.before + ' → ' + r3.after + '), which sends the model to its fallback');
  await b.close(); server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? '✗ check-objects-runtime: FAILED' : '✓ check-objects-runtime: all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
