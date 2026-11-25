//check-bake.mjs — Compile Land's KTX2 pass, on the Node side (editor/scripts/bake-ktx2.mjs).
//
//  · the PNG writer produces files a decoder reads back exactly (the encoders' input)
//  · the command lines ask each encoder for a UASTC 2D ARRAY with mips, in the right colour space
//  · with an encoder installed: a real bake, its header checked, the cache hit on a second bake,
//    and a refusal of a file that is not what the runtime was promised
//  · with none installed: probe() says so, which is what makes the compile ship PNGs
//
//  node tests/test-ktx2/check-bake.mjs        (ALAND_KTX2_ENCODER=/path/to/basisu to pick one)
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const K = await import(path.join(ROOT, 'editor/scripts/bake-ktx2.mjs'));

let pass = 0, fail = 0;
const check = (c, m) => { if (c) { pass++; console.log('[ ok ] ' + m); } else { fail++; console.log('[FAIL] ' + m); } };

//--- 1. the PNG writer ------------------------------------------------------------------------------
function decodePng(buf) {
  let o = 8, w = 0, h = 0, ct = 0, idat = [], chunks = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8), data = buf.subarray(o + 8, o + 8 + len);
    chunks.push(type);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    if (type === 'IDAT') idat.push(data);
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) raw.copy(px, y * w * 3, y * (w * 3 + 1) + 1, (y + 1) * (w * 3 + 1));
  return {w, h, ct, px, chunks};
}
{
  const w = 13, h = 7, rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37 + 11) & 255;
  const d = decodePng(K.encodePng(rgba, w, h, true));
  check(d.w === w && d.h === h && d.ct === 2, 'encodePng writes an RGB PNG of the right size (odd sizes too)');
  let same = true;
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) if (d.px[i * 3 + c] !== rgba[i * 4 + c]) same = false;
  check(same, 'and its pixels are the layer bytes exactly (alpha dropped: no terrain shader reads it)');
  check(d.chunks.includes('sRGB'), 'an sRGB map says so in the file');
  check(decodePng(K.encodePng(rgba, w, h, false)).chunks.includes('gAMA'), 'a linear map says gAMA 1.0, so no encoder guesses sRGB');
}

//--- 2. command lines -------------------------------------------------------------------------------
{
  const ins = ['a.png', 'b.png', 'c.png'];
  const bu = (m) => K.commandLine({kind: 'basisu'}, m, ins, 'o.ktx2');
  const has = (a, ...xs) => xs.every((x) => a.includes(x));
  check(has(bu('albedo'), '-ktx2', '-uastc', '-tex_array', '-mipmap', '-mip_srgb') && !bu('albedo').includes('-linear'),
        'basisu: albedo is a UASTC KTX2 array with sRGB mips');
  check(has(bu('normal'), '-normal_map', '-mip_renorm') && !bu('normal').includes('-uastc_rdo_l'),
        'basisu: normals get the normal-map tuning, renormalized mips, and no RDO');
  check(has(bu('orm'), '-linear', '-uastc_rdo_l'), 'basisu: ORM is linear (RDO on, for size)');
  const tk = K.commandLine({kind: 'toktx'}, 'albedo', ins, 'o.ktx2');
  check(has(tk, '--encode', 'uastc', '--genmipmap', '--layers', '3') && tk[tk.indexOf('--assign_oetf') + 1] === 'srgb',
        'toktx: UASTC, mips, a 3-layer array, sRGB');
  const kc = K.commandLine({kind: 'ktx'}, 'orm', ins, 'o.ktx2');
  check(kc[0] === 'create' && has(kc, '--encode', 'uastc', '--generate-mipmap', '--layers', 'R8G8B8_UNORM') && kc[kc.length - 1] === 'o.ktx2',
        'ktx create: UASTC, mips, a 3-layer array, linear, output last');
  check(!K.commandLine({kind: 'basisu'}, 'albedo', ins, 'o', {rdoLambda: 0}).includes('-uastc_rdo_l'), 'rdoLambda 0 turns RDO off');
  //The project's Texture compression setting picks the codec per map.
  check(K.codecFor('balanced', 'albedo') === 'etc1s' && K.codecFor('balanced', 'normal') === 'uastc' && K.codecFor('balanced', 'orm') === 'etc1s',
        'balanced: ETC1S colour and surface maps, UASTC normal maps');
  check(['albedo', 'normal', 'orm'].every((m) => K.codecFor('small', m) === 'etc1s' && K.codecFor('quality', m) === 'uastc'),
        'small: ETC1S everywhere; quality: UASTC everywhere');
  const e = (tool) => K.commandLine({kind: tool}, 'albedo', ins, 'o.ktx2', {codec: 'etc1s'});
  check(!e('basisu').includes('-uastc') && e('basisu').includes('-q') && !e('basisu').includes('-uastc_rdo_l'), 'basisu ETC1S: no -uastc, a quality level, no UASTC RDO');
  check(e('toktx')[e('toktx').indexOf('--encode') + 1] === 'etc1s' && e('ktx')[e('ktx').indexOf('--encode') + 1] === 'basis-lz', 'toktx / ktx create ask for ETC1S (basis-lz)');
}

//--- 3. a real bake ---------------------------------------------------------------------------------
const tools = await K.probe();
if (!tools.length) {
  console.log('SKIP real bake: no encoder installed (basisu, toktx, ktx). The compile ships PNGs on such a machine.');
} else {
  console.log('encoder: ' + tools.map((t) => t.kind + ' ' + t.version).join(', '));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aland-ktx2-'));
  try {
    const W = 64, H = 32, N = 3, job = path.join(tmp, 'job'), dest = path.join(tmp, 'dist'), cache = path.join(tmp, 'cache');
    const layer = (k, map) => {
      const a = new Uint8Array(W * H * 4);
      for (let i = 0; i < W * H; i++) {
        const x = i % W, y = (i / W) | 0;
        a[i * 4] = (x * 4 + k * 60) & 255; a[i * 4 + 1] = (y * 8 + map.length * 9) & 255; a[i * 4 + 2] = 128 + ((x ^ y) & 31); a[i * 4 + 3] = 255;
      }
      return a;
    };
    for (const map of K.MAPS) for (let k = 0; k < N; k++) await K.writeLayer(job, map, k, W, H, layer(k, map));
    let threw = null;
    try { await K.writeLayer(job, 'albedo', 0, W, H, new Uint8Array(10)); } catch (e) { threw = e; }
    check(threw, 'a layer of the wrong size is refused before it reaches an encoder');
    const t0 = Date.now();
    const r = await K.bakeJob({jobDir: job, destDir: dest, cacheDir: cache, spec: {layers: N, w: W, h: H}});
    const ms = Date.now() - t0;
    check(r.ok && K.MAPS.every((m) => r.files[m] && !r.files[m].cached), 'a first bake encodes all three maps (' + ms + ' ms)');
    for (const map of K.MAPS) {
      const hd = K.readKtx2Header(await fs.readFile(path.join(dest, map + '.ktx2')));
      const model = map === 'normal' ? 166 : 163;
      check(hd && hd.layerCount === N && hd.pixelWidth === W && hd.pixelHeight === H && hd.levelCount === 7 && hd.colorModel === model,
            map + '.ktx2 (default: balanced) is a ' + N + '-layer ' + W + 'x' + H + ' ' + (model === 166 ? 'UASTC' : 'ETC1S') + ' array with its full mip chain (' + (hd && hd.levelCount) + ' levels)');
      check(hd && (hd.transfer === 2) === (map === 'albedo'), map + ' is ' + (map === 'albedo' ? 'sRGB' : 'linear') + ' in the file (transfer ' + (hd && hd.transfer) + ')');
    }
    for (const mode of ['quality', 'small']) {
      const dm = path.join(tmp, 'dist-' + mode);
      const rm = await K.bakeJob({jobDir: job, destDir: dm, cacheDir: cache, spec: {layers: N, w: W, h: H, settings: {mode}}});
      const models = [];
      for (const map of K.MAPS) models.push(K.readKtx2Header(await fs.readFile(path.join(dm, map + '.ktx2'))).colorModel);
      check(models.every((m) => m === (mode === 'quality' ? 166 : 163)) && K.MAPS.every((m) => !rm.files[m].cached),
            mode + ': every map is ' + (mode === 'quality' ? 'UASTC' : 'ETC1S') + ' (and the mode is part of the cache key)');
    }
    const r2 = await K.bakeJob({jobDir: job, destDir: dest, cacheDir: cache, spec: {layers: N, w: W, h: H}});
    check(K.MAPS.every((m) => r2.files[m].cached), 'a second bake of the same layers is served from the cache');
    await K.writeLayer(job, 'orm', 1, W, H, layer(9, 'orm'));
    const r3 = await K.bakeJob({jobDir: job, destDir: dest, cacheDir: cache, spec: {layers: N, w: W, h: H}});
    check(r3.files.albedo.cached && r3.files.normal.cached && !r3.files.orm.cached, 'changing one ORM layer re-encodes the ORM array only');
    const buf = await fs.readFile(path.join(dest, 'albedo.ktx2'));
    check(K.checkKtx2(buf, {w: W, h: H, layers: N + 1}) !== null, 'checkKtx2 refuses a file with the wrong layer count');
    check(K.checkKtx2(buf, {w: W, h: H, layers: N, srgb: false}) !== null, 'and one in the wrong colour space');
    let missing = null;
    try { await K.bakeJob({jobDir: job, destDir: dest, cacheDir: cache, spec: {layers: N + 1, w: W, h: H}}); } catch (e) { missing = e; }
    check(missing && /never sent/.test(missing.message), 'a bake missing a layer fails (and the compile ships PNGs) instead of shipping a short array');
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
}

console.log('');
console.log((fail ? '✗' : '✓') + ' check-bake: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
