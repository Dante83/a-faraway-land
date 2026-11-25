//check-objects.mjs — the size pass's KTX2 for OBJECT textures (editor/optimize-dist.mjs), in Node,
//on a real GLB (glb-fixture.mjs) and real Materials-tab maps:
//
//  · a GLB's opaque textures become KHR_texture_basisu images (sRGB colour, linear data, the
//    normal map as one), capped at maxTex with whole compressed blocks; the transparent one is
//    left exactly as it was; the model's WebP version ships beside it as -fallback.glb
//  · a Materials-tab map is copied unchanged and gets a .ktx2 beside it, stored bottom row first
//    (it loads with flipY); a transparent one, or one with mixed usage, gets none
//  · ktx2:false, and no encoder, both leave the build exactly as before
//
//  node tests/test-ktx2/check-objects.mjs     (needs ffmpeg; the KTX2 parts need an encoder)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const K = await import(path.join(ROOT, 'editor/scripts/bake-ktx2.mjs'));
const O = await import(path.join(ROOT, 'editor/optimize-dist.mjs'));
const {buildFixture, glbJson} = await import('./glb-fixture.mjs');

let pass = 0, fail = 0;
const check = (c, m) => { if (c) { pass++; console.log('[ ok ] ' + m); } else { fail++; console.log('[FAIL] ' + m); } };

const tools = await K.probe();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aland-objktx2-'));
try {
  const fx = buildFixture(path.join(tmp, 'src'), K);
  const cache = path.join(tmp, 'cache');
  const dest = path.join(tmp, 'dist', 'objects', 'tree', 'lod0.glb');
  const fb = O.fallbackName(dest);

  if (!tools.length) {
    const r = await O.optimizeAsset({kind: 'glb', src: fx.glb, dest, cacheDir: cache, opts: {maxTex: 1024}});
    check(r.ktx2 && r.ktx2.reason === 'no-encoder' && !fs.existsSync(fb), 'no encoder: the GLB is the WebP one, as before, with no fallback file');
    console.log('SKIP the rest: no KTX2 encoder installed');
  } else {
    console.log('encoder: ' + tools.map((t) => t.kind + ' ' + t.version).join(', '));
    //--- 1. a GLB ---------------------------------------------------------------------------------
    const r = await O.optimizeAsset({kind: 'glb', src: fx.glb, dest, cacheDir: cache, opts: {maxTex: 1024, webpQuality: 82}});
    check(r.ktx2 && r.ktx2.converted === 4, 'the four opaque textures are re-encoded (' + JSON.stringify(r.ktx2) + ')');
    const J = glbJson(fs.readFileSync(dest)), JF = glbJson(fs.readFileSync(fb));
    check((J.extensionsRequired || []).includes('KHR_texture_basisu'), 'the GLB requires KHR_texture_basisu (its fallback is the other file)');
    check(J.images.filter((im) => im.mimeType === 'image/ktx2').length === 4 && J.images[2].mimeType === 'image/png',
          'images 0,1,3,4 are KTX2; the transparent leaf (image 2) is still its PNG');
    check(J.textures[0].extensions.KHR_texture_basisu.source === 0 && J.textures[0].source === undefined && J.textures[2].source === 2,
          'textures point at their KTX2 through the extension; the leaf texture is untouched');
    check(!(J.extensionsUsed || []).includes('EXT_texture_webp'), 'no leftover EXT_texture_webp in the KTX2 GLB');
    const bin = fs.readFileSync(dest), jl = bin.readUInt32LE(12), bo = 20 + jl + 8;
    const ktxOf = (i) => { const v = J.bufferViews[J.images[i].bufferView]; return bin.subarray(bo + (v.byteOffset || 0), bo + (v.byteOffset || 0) + v.byteLength); };
    const h0 = K.readKtx2Header(ktxOf(0)), h1 = K.readKtx2Header(ktxOf(1)), h4 = K.readKtx2Header(ktxOf(4));
    check(h0 && h0.pixelWidth === 1024 && h0.pixelHeight === 512 && h0.levelCount === 11,
          'the 1500x750 JPEG ships at 1024x512 (maxTex, whole blocks) with all its mips (' + (h0 && h0.pixelWidth + 'x' + h0.pixelHeight + ', ' + h0.levelCount) + ')');
    check(h0 && h0.transfer === 2 && h1 && h1.transfer === 1 && h4 && h4.transfer === 1, 'base colour is sRGB; the normal and ORM maps are linear');
    check(JF.images.every((im) => im.mimeType === 'image/webp' || im.mimeType === 'image/png') && !(JF.extensionsUsed || []).includes('KHR_texture_basisu'),
          'the -fallback.glb is the plain WebP model, as builds shipped it before');
    const r2 = await O.optimizeAsset({kind: 'glb', src: fx.glb, dest, cacheDir: cache, opts: {maxTex: 1024, webpQuality: 82}});
    check(r2.ktx2.converted === 4 && Buffer.compare(fs.readFileSync(dest), bin) === 0, 'a second compile gives the same GLB (from the per-image cache)');

    //--- 2. Materials-tab maps --------------------------------------------------------------------
    const tdir = path.join(tmp, 'dist', 'objects', 'textures');
    const t1 = await O.optimizeAsset({kind: 'texture', src: fx.files.albedo, dest: path.join(tdir, 'a.jpg'), cacheDir: cache, opts: {map: 'albedo', maxTex: 2048}});
    check(t1.ktx2.converted === 1 && fs.existsSync(path.join(tdir, 'a.jpg.ktx2')), 'an opaque map gets <file>.ktx2 beside it');
    check(Buffer.compare(fs.readFileSync(path.join(tdir, 'a.jpg')), fs.readFileSync(fx.files.albedo)) === 0, 'and the original ships unchanged (the fallback)');
    //Orientation: transcode the .ktx2 and compare its FIRST row with the source's LAST row.
    const require = createRequire(import.meta.url);
    const BASIS = require(path.join(ROOT, 'src/js/vendor/basis_transcoder.js'));
    const M = await BASIS({wasmBinary: fs.readFileSync(path.join(ROOT, 'src/js/vendor/basis_transcoder.wasm'))}); M.initializeBasis();
    const tex = await O.optimizeAsset({kind: 'texture', src: fx.files.orm, dest: path.join(tdir, 'orm.png'), cacheDir: cache, opts: {map: 'orm'}});
    const kf = new M.KTX2File(new Uint8Array(fs.readFileSync(path.join(tdir, 'orm.png.ktx2')))); kf.startTranscoding();
    const px = new Uint8Array(kf.getImageTranscodedSizeInBytes(0, 0, 0, 13)); kf.transcodeImage(px, 0, 0, 0, 13, 0, -1, -1); kf.close(); kf.delete();
    //orm.png's B channel is y/255: row 0 = 0, row 255 = 255. Flipped, the KTX2's row 0 holds ~255.
    check(tex.ktx2.converted === 1 && px[2] > 240 && px[(255 * 256) * 4 + 2] < 15, 'the .ktx2 is stored bottom row first, so it matches a flipY-loaded PNG (row 0 B=' + px[2] + ')');
    const t3 = await O.optimizeAsset({kind: 'texture', src: fx.files.leaf, dest: path.join(tdir, 'leaf.png'), cacheDir: cache, opts: {map: 'albedo'}});
    check(t3.ktx2.converted === 0 && t3.ktx2.reason === 'alpha' && !fs.existsSync(path.join(tdir, 'leaf.png.ktx2')), 'a map with transparency gets no .ktx2');
    const t4 = await O.optimizeAsset({kind: 'texture', src: fx.files.flat, dest: path.join(tdir, 'mixed.png'), cacheDir: cache, opts: {map: null}});
    check(t4.ktx2.converted === 0 && t4.ktx2.reason === 'usage', 'a map used both as colour and as data gets none');

    //--- 3. off -------------------------------------------------------------------------------------
    const dest2 = path.join(tmp, 'dist', 'objects', 'rock', 'lod0.glb');
    const r3 = await O.optimizeAsset({kind: 'glb', src: fx.glb, dest: dest2, cacheDir: cache, opts: {maxTex: 1024, ktx2: false}});
    check(r3.ktx2.reason === 'off' && !fs.existsSync(O.fallbackName(dest2)) && !(glbJson(fs.readFileSync(dest2)).extensionsUsed || []).includes('KHR_texture_basisu'),
          'ktx2:false ships the WebP GLB exactly as before');
    const memBefore = (w, h) => w * h * 4 * 4 / 3 / 1048576, memAfter = (w, h) => w * h * 4 / 3 / 1048576;
    console.log(`    per 4096² texture: ~${memBefore(4096, 4096).toFixed(0)} MB as RGBA8 → ~${memAfter(4096, 4096).toFixed(0)} MB as BC7; per 8192²: ${memBefore(8192, 8192).toFixed(0)} → ${memAfter(8192, 8192).toFixed(0)} MB (and maxTex caps both)`);
  }
} finally {
  fs.rmSync(tmp, {recursive: true, force: true});
}
console.log('');
console.log((fail ? '✗' : '✓') + ' check-objects: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
