//check-runtime.js — a compiled world's KTX2 terrain textures, end to end, on a real WebGL2 context.
//
//The whole chain with nothing mocked: test materials as PNGs → MaterialLibrary._rasterizeLayer in
//the page (what Compile Land runs) → editor/scripts/bake-ktx2.mjs (a real encoder) → the vendored
//Basis transcoder in a worker → THREE.CompressedArrayTexture bound by MaterialLibrary's precompiled
//mode. Then the SAME materials load through the PNG path, and what the GPU samples from each is
//compared texel by texel:
//
//  · albedo / ORM: PSNR, and the worst texel — "indistinguishable at play distance" in numbers
//  · normals: the angle between the two decoded normals
//  · height: the R8 (or RGBA8 with emissive) height array, the height ranges and the param table are
//    IDENTICAL between the two paths (getDisplacementAt's parity with the GPU depends on it)
//  · VRAM: the estimate drops, and the log line says which format
//  · fallback: a missing .ktx2, a stale names list, and a forced "no compressed format" all still
//    load a working library
//
//  AFRAME_DIST=/path/aframe.min.js node tests/test-ktx2/check-runtime.js
//Needs an encoder (basisu, toktx or ktx; ALAND_KTX2_ENCODER to pick); SKIPs without one.
const fs = require('fs'), path = require('path'), http = require('http'), os = require('os');
const { execSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const { chromium } = (() => { try{ return require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }catch(_){ return require('playwright'); } })();

(async () => {
  const K = await import(path.join(ROOT, 'editor/scripts/bake-ktx2.mjs'));
  const tools = await K.probe();
  if(!tools.length){ console.log('SKIP: no KTX2 encoder installed (basisu, toktx or ktx)'); process.exit(0); }
  const AFRAME = process.env.AFRAME_DIST || null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aland-ktx2rt-'));

  //--- test materials: smooth, structured maps (like real ground), not white noise ---------------------
  const S = 256;
  const noise = (x, y, f, s) => {
    let v = 0, a = 1, n = 0;
    for(let o = 0; o < 4; o++){
      v += a * Math.sin((x * f + s * 13.1) * 0.071 * (o + 1) + Math.cos((y * f + s * 7.3) * 0.053 * (o + 1)) * 2.1) *
               Math.cos((y * f - s * 3.7) * 0.067 * (o + 1) + Math.sin(x * 0.031 * (o + 1)) * 1.7);
      n += a; a *= 0.55;
    }
    return 0.5 + 0.5 * v / n;
  };
  const writePng = (name, fn, srgb) => {
    const a = new Uint8Array(S * S * 4);
    for(let y = 0; y < S; y++) for(let x = 0; x < S; x++){
      const p = fn(x, y), o = (y * S + x) * 4;
      a[o] = p[0]; a[o + 1] = p[1]; a[o + 2] = p[2]; a[o + 3] = 255;
    }
    fs.writeFileSync(path.join(tmp, name), K.encodePng(a, S, S, srgb));
  };
  const clamp8 = (v) => Math.max(0, Math.min(255, Math.round(v)));
  const MATS = ['rock', 'sand', 'moss', 'lava'];
  MATS.forEach((m, s) => {
    const hgt = (x, y) => noise(x, y, 1 + s * 0.4, s);
    writePng(m + '_a.png', (x, y) => { const v = hgt(x, y); return [clamp8(60 + 150 * v + s * 20), clamp8(50 + 120 * noise(x, y, 2, s + 5)), clamp8(40 + 90 * v * (1 - s * 0.2))]; }, true);
    writePng(m + '_n.png', (x, y) => {
      const dx = (hgt(x + 1, y) - hgt(x - 1, y)) * 6, dy = (hgt(x, y + 1) - hgt(x, y - 1)) * 6;
      const l = Math.hypot(dx, dy, 1);
      return [clamp8((-dx / l * 0.5 + 0.5) * 255), clamp8((-dy / l * 0.5 + 0.5) * 255), clamp8((1 / l * 0.5 + 0.5) * 255)];
    }, false);
    writePng(m + '_o.png', (x, y) => [clamp8(200 + 55 * hgt(x, y)), clamp8(150 + 100 * noise(x, y, 3, s + 9)), s === 3 ? 0 : clamp8(30 * noise(x, y, 5, s))], false);
    writePng(m + '_h.png', (x, y) => { const v = clamp8(30 + 200 * hgt(x, y)); return [v, v, v]; }, false);
  });
  writePng('lava_e.png', (x, y) => { const v = noise(x, y, 4, 2) > 0.7 ? 255 : 0; return [v, clamp8(v * 0.4), 0]; }, true);

  //--- a server: the repo, the test maps, and the bake endpoints (the real module) ----------------------
  const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.png': 'image/png', '.ktx2': 'image/ktx2', '.html': 'text/html' };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    try {
      if(req.method === 'POST' && u.pathname === '/ktx2-layer'){
        const chunks = []; for await (const c of req) chunks.push(c);
        const q = u.searchParams;
        await K.writeLayer(path.join(tmp, 'job-' + q.get('job')), q.get('map'), +q.get('layer'), +q.get('w'), +q.get('h'), Buffer.concat(chunks));
        res.end('{}'); return;
      }
      if(req.method === 'POST' && u.pathname === '/ktx2-bake'){
        const chunks = []; for await (const c of req) chunks.push(c);
        const b = JSON.parse(Buffer.concat(chunks).toString());
        const r = await K.bakeJob({ jobDir: path.join(tmp, 'job-' + b.job), destDir: path.join(tmp, 'arrays-' + b.job), cacheDir: path.join(tmp, 'cache'),
                                    spec: { layers: b.layers, w: b.w, h: b.h, settings: { mode: b.mode || 'balanced' } } });
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(r)); return;
      }
      let file;
      if(u.pathname === '/_aframe.js') file = AFRAME;
      else if(u.pathname.startsWith('/t/')) file = path.join(tmp, u.pathname.slice(3));
      else if(u.pathname === '/') { res.setHeader('Content-Type', 'text/html'); res.end(PAGE); return; }
      else file = path.join(ROOT, u.pathname);
      if(!file || !path.resolve(file).startsWith(path.resolve(file === AFRAME ? AFRAME : (u.pathname.startsWith('/t/') ? tmp : ROOT)))) throw new Error('outside');
      const data = fs.readFileSync(file);
      res.setHeader('Content-Type', MIME[path.extname(file)] || 'application/octet-stream');
      res.end(data);
    } catch(e){ res.statusCode = 404; res.end(String(e.message)); }
  });
  const PAGE = `<!doctype html><html><head>
<script src="${AFRAME ? '/_aframe.js' : 'https://aframe.io/releases/1.8.0/aframe.min.js'}"></script>
<script>window.ALand = { core: {}, runtime: {} };</script>
<script src="/src/js/runtime/shading/MaterialLibrary.js"></script>
<script src="/src/js/runtime/shading/MaterialKTX2.js"></script>
</head><body></body></html>`;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port + '/';

  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await b.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(m.text()));
  page.on('pageerror', (e) => logs.push('PAGEERROR ' + e.message));
  await page.goto(base, { waitUntil: 'load' });

  let failed = false;
  const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if(!c) failed = true; };

  //`mode`: the project's Texture compression (bake-ktx2.mjs MODES) the arrays are baked at.
  const scenario = async (names, job, force, mode) => page.evaluate(async ({ names, job, force, S, mode }) => {
    const ML = ALand.runtime.MaterialLibrary, KT = ALand.runtime.MaterialKTX2;
    const out = { log: [] };
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = S;
    const renderer = window.__r || (window.__r = new THREE.WebGLRenderer({ canvas }));
    ML._renderer = renderer;
    KT.FORCE_FORMAT = force || null;
    const entry = (n) => {
      const e = { name: n, albedo: n + '_a.png', normal: n + '_n.png', orm: n + '_o.png', height: n + '_h.png', tiling: 4 };
      if(n === 'lava'){ e.emissive = 'lava_e.png'; e.emissiveIntensity = 300; }
      return e;
    };

    //1. the PNG path (the editor, or a world compiled without the tool)
    const png = new ML(names.map(entry), '/t/');
    await png.load();

    //2. what Compile Land does: rasterize each layer with the runtime's own code, post it, bake
    const W = S, H = S;
    for(let k = 0; k < names.length; k++){
      const m = entry(names[k]);
      const set = { albedo: await ML.prototype._loadImage('/t/' + m.albedo), normal: await ML.prototype._loadImage('/t/' + m.normal), orm: await ML.prototype._loadImage('/t/' + m.orm) };
      const lay = ML.prototype._rasterizeLayer(set, {}, W, H);
      for(const [map, bytes] of [['albedo', lay.aData], ['normal', lay.nData], ['orm', lay.oData]]){
        await fetch('/ktx2-layer?job=' + job + '&map=' + map + '&layer=' + k + '&w=' + W + '&h=' + H, { method: 'POST', body: bytes });
      }
    }
    const t0 = performance.now();
    out.bake = await (await fetch('/ktx2-bake', { method: 'POST', body: JSON.stringify({ job, layers: names.length, w: W, h: H, mode }) })).json();
    out.bakeMs = performance.now() - t0;
    const arrays = { version: 1, codec: 'uastc', width: W, height: H, layers: names.length, names: names.slice(),
                     albedo: 'arrays-' + job + '/albedo.ktx2', normal: 'arrays-' + job + '/normal.ktx2', orm: 'arrays-' + job + '/orm.ktx2',
                     sources: [names[0]] };

    //3. the compiled world
    const info = console.info; const lines = [];
    console.info = function(s){ lines.push(String(s)); info.apply(console, arguments); };
    const t1 = performance.now();
    const ktx = new ML(names.map(entry), '/t/', { arrays });
    await ktx.load();
    out.loadMs = performance.now() - t1;
    console.info = info;
    out.logLine = lines.filter((l) => /MaterialLibrary loaded/.test(l)).pop() || null;
    out.precompiled = ktx.precompiled;
    out.isCompressed = !!(ktx.albedoArray && ktx.albedoArray.isCompressedArrayTexture);
    out.albedoSRGB = ktx.albedoArray && ktx.albedoArray.colorSpace;
    out.normalCS = ktx.normalArray && ktx.normalArray.colorSpace;
    out.aniso = ktx.albedoArray && ktx.albedoArray.anisotropy;
    out.minFilter = ktx.albedoArray && ktx.albedoArray.minFilter === THREE.LinearMipmapLinearFilter;
    out.vram = { png: png.vramMB(), ktx: ktx.vramMB() };
    out.stride = { png: png._heightStride, ktx: ktx._heightStride };
    out.sourcesKept = !!(ktx.materials[0]._sources && ktx.materials[0]._sources.albedo);
    out.sourcesDropped = !(ktx.materials[1]._sources && ktx.materials[1]._sources.albedo);
    out.readOnly = ktx.addMaterial({ name: 'x' }, {}) === -1;

    //Height + parameters: identical bytes
    const eqArr = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);
    out.heightSame = eqArr(png._heightData, ktx._heightData) && png._w === ktx._w;
    out.paramsSame = eqArr(png.paramsTex.image.data, ktx.paramsTex.image.data);
    out.flagsSame = eqArr(png.hasHeight, ktx.hasHeight) && eqArr(png.heightLo, ktx.heightLo) && eqArr(png.heightHi, ktx.heightHi);

    //4. what the GPU samples, from both: every layer of every map, at mip 0 and at a far mip
    const rt = new THREE.WebGLRenderTarget(S, S, { type: THREE.FloatType, depthBuffer: false });
    const scene = new THREE.Scene(), cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: { u_arr: { value: null }, u_layer: { value: 0 }, u_lod: { value: 0 } },
      vertexShader: 'out vec2 v_uv; void main(){ v_uv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: 'precision highp sampler2DArray; uniform sampler2DArray u_arr; uniform float u_layer; uniform float u_lod; in vec2 v_uv; out vec4 o;' +
                      'void main(){ o = vec4(textureLod(u_arr, vec3(v_uv, u_layer), u_lod).rgb, 1.0); }'
    });
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
    const grab = (tex, layer, lod) => {
      mat.uniforms.u_arr.value = tex; mat.uniforms.u_layer.value = layer; mat.uniforms.u_lod.value = lod;
      renderer.setRenderTarget(rt); renderer.render(scene, cam); renderer.setRenderTarget(null);
      const px = new Float32Array(S * S * 4); renderer.readRenderTargetPixels(rt, 0, 0, S, S, px); return px;
    };
    const gl = renderer.getContext();
    while(gl.getError() !== gl.NO_ERROR){}
    const toSRGB = (v) => v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
    out.maps = {};
    for(const map of ['albedo', 'normal', 'orm']){
      const res = [];
      for(let k = 0; k < names.length; k++){
        for(const lod of [0, 4]){
          const a = grab(png[map + 'Array'], k, lod), c = grab(ktx[map + 'Array'], k, lod);
          let se = 0, worst = 0, angSum = 0, angMax = 0, mean = 0, n = 0;
          for(let i = 0; i < S * S; i++){
            if(map === 'normal'){
              const ax = a[i*4]*2-1, ay = a[i*4+1]*2-1, az = a[i*4+2]*2-1, cx = c[i*4]*2-1, cy = c[i*4+1]*2-1, cz = c[i*4+2]*2-1;
              const d = (ax*cx + ay*cy + az*cz) / (Math.hypot(ax, ay, az) * Math.hypot(cx, cy, cz));
              const ang = Math.acos(Math.min(1, d)) * 180 / Math.PI; angSum += ang; angMax = Math.max(angMax, ang);
            }
            for(let ch = 0; ch < 3; ch++){
              //albedo is compared as it is displayed (sRGB-encoded), the rest as the raw data
              const x = map === 'albedo' ? toSRGB(a[i*4+ch]) : a[i*4+ch], y = map === 'albedo' ? toSRGB(c[i*4+ch]) : c[i*4+ch];
              se += (x - y) * (x - y); worst = Math.max(worst, Math.abs(x - y)); mean += y; n++;
            }
          }
          const mse = se / n;
          res.push({ layer: k, lod, psnr: mse > 0 ? 10 * Math.log10(1 / mse) : 99, worst: worst * 255, angMean: angSum / (S * S), angMax, mean: mean / n });
        }
      }
      out.maps[map] = res;
    }
    out.glError = gl.getError();
    out.format = ktx.precompiled && ktx.precompiled.gpuFormat;

    //5. fallbacks
    const warn = console.warn; const warns = []; console.warn = function(s){ warns.push(String(s)); };
    const gone = new ML(names.map(entry), '/t/', { arrays: Object.assign({}, arrays, { albedo: 'nope/albedo.ktx2' }) });
    await gone.load();
    out.fallback404 = !gone.precompiled && !!(gone.albedoArray && gone.albedoArray.isDataArrayTexture) && !!gone._albedoData;
    const stale = new ML(names.slice().reverse().map(entry), '/t/', { arrays });
    await stale.load();
    out.fallbackStale = !stale.precompiled && !!stale._albedoData;
    console.warn = warn;
    out.warns = warns;
    [png, ktx, gone, stale].forEach((l) => ['albedoArray', 'normalArray', 'ormArray', 'heightArray'].forEach((k) => l[k] && l[k].dispose()));
    return out;
  }, { names, job, force, S, mode });

  const report = (r, label) => {
    console.log('--- ' + label + ': ' + r.format + (r.precompiled ? '' : ' (NOT precompiled)') + ', bake ' + r.bakeMs.toFixed(0) + ' ms, load ' + r.loadMs.toFixed(0) + ' ms');
    console.log('    ' + r.logLine);
    ok(!!r.precompiled, 'the library loads in precompiled mode from the baked KTX2 arrays');
    ok(r.glError === 0, 'no WebGL error uploading or sampling them');
    ok(r.albedoSRGB === 'srgb' && r.normalCS === '', 'albedo samples as sRGB, normal/ORM as data (THREE.NoColorSpace)');
    ok(r.minFilter && r.aniso >= 1, 'trilinear and anisotropic filtering kept (anisotropy ' + r.aniso + ')');
    ok(r.heightSame, 'the height array is byte-identical to the PNG path (getDisplacementAt parity)');
    ok(r.flagsSame && r.paramsSame, 'hasHeight, the height ranges and the whole param table are identical too');
    ok(r.sourcesKept && r.sourcesDropped, "a road material keeps its source images, the rest don't hold them");
    ok(r.readOnly, 'a precompiled library refuses edits (the editor never loads one)');
    ok(r.fallback404, 'a missing .ktx2 falls back to the PNG path');
    ok(r.fallbackStale, 'arrays baked for a different material list are ignored');
    const worstOf = (map, key, lod) => r.maps[map].filter((x) => x.lod === lod).reduce((m, x) => key === 'psnr' ? Math.min(m, x[key]) : Math.max(m, x[key]), key === 'psnr' ? 99 : 0);
    for(const map of ['albedo', 'orm']){
      console.log(`    ${map}: PSNR mip0 ≥ ${worstOf(map, 'psnr', 0).toFixed(1)} dB (worst texel ${worstOf(map, 'worst', 0).toFixed(0)}/255), mip4 ≥ ${worstOf(map, 'psnr', 4).toFixed(1)} dB`);
    }
    console.log(`    normal: PSNR mip0 ≥ ${worstOf('normal', 'psnr', 0).toFixed(1)} dB, mean angle ≤ ${worstOf('normal', 'angMean', 0).toFixed(2)}°, worst ${worstOf('normal', 'angMax', 0).toFixed(1)}° (mip0); mip4 mean ≤ ${worstOf('normal', 'angMean', 4).toFixed(2)}°`);
    return worstOf;
  };

  //A: no emissive (R8 height), the GPU's best format, Texture compression: Best quality (UASTC)
  const A = await scenario(['rock', 'sand', 'moss'], 'a', null, 'quality');
  const wA = report(A, 'three materials, no emissive, Best quality');
  ok(A.stride.png === 1 && A.stride.ktx === 1, 'height is R8 on both paths');
  ok(wA('albedo', 'psnr', 0) > 38 && wA('orm', 'psnr', 0) > 38, 'albedo and ORM above 38 dB at full resolution');
  //These test normals are deliberately rough (features ~10 texels across, steep), where any 4x4 block
  //codec errs most; on smooth content UASTC holds ~50 dB. Two-channel layouts (XY, XXXY) measured no
  //better than RGB here, so the RGB layout stays and terrain.frag samples both paths the same way.
  ok(wA('normal', 'psnr', 0) > 36 && wA('normal', 'angMean', 0) < 2.5, 'normals above 36 dB, within 2.5° on average (rough test content)');
  ok(wA('albedo', 'psnr', 4) > 30 && wA('normal', 'angMean', 4) < 3, 'far mips agree too (baked mips vs the GPU box filter)');
  if(A.format !== 'RGBA8') ok(A.vram.ktx < A.vram.png * 0.45, 'VRAM estimate ' + A.vram.png.toFixed(1) + ' → ' + A.vram.ktx.toFixed(1) + ' MB');
  ok(/KTX2/.test(A.logLine) && /MB VRAM/.test(A.logLine), 'the load line names the format and the new estimate');

  //B: an emissive material (RGBA8 height), and the "no compressed format at all" device
  const B = await scenario(['rock', 'sand', 'moss', 'lava'], 'b', 'RGBA8', 'quality');
  const wB = report(B, 'four materials with emissive, forced RGBA8 transcode');
  ok(B.stride.png === 4 && B.stride.ktx === 4, 'an emissive material keeps the height array RGBA8 on both paths');
  ok(B.format === 'RGBA8' && !B.isCompressed, 'a device with no compressed format gets RGBA8 (the PNG path cost, never a failure)');
  ok(wB('albedo', 'psnr', 0) > 38, 'and the same picture');

  //C, D: the smaller levels, whose colour and surface maps are ETC1S (BasisLZ): the same transcoder,
  //the same GPU formats, a smaller download and a softer picture. Floors set below what this
  //content measures, for the softness ETC1S is chosen to accept — not the UASTC bar above.
  for (const [mode, job] of [['balanced', 'c'], ['small', 'd']]) {
    const R = await scenario(['rock', 'sand', 'moss'], job, null, mode);
    const w = report(R, 'three materials, ' + mode);
    ok(R.heightSame && R.paramsSame, mode + ': height and parameters still identical (heights are never compressed)');
    ok(w('albedo', 'psnr', 0) > 30 && w('orm', 'psnr', 0) > 30, mode + ': ETC1S colour and surface maps above 30 dB');
    if (mode === 'balanced') ok(w('normal', 'psnr', 0) > 36, 'balanced: normal maps stay UASTC (above 36 dB, as Best quality)');
    else ok(w('normal', 'psnr', 0) > 25, 'small: ETC1S normal maps load and resemble the originals (> 25 dB; blockier by design)');
    if (R.format !== 'RGBA8') ok(R.vram.ktx < R.vram.png * 0.45, mode + ': the same quarter of the graphics memory');
  }

  const errs = logs.filter((l) => /PAGEERROR|GL_INVALID|WebGL: INVALID/.test(l));
  ok(!errs.length, 'no page or WebGL errors' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));
  await b.close();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? '✗ check-runtime: FAILED' : '✓ check-runtime: all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
