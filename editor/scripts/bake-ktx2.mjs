//bake-ktx2.mjs — Compile Land's GPU-texture pass: the terrain's albedo, normal and ORM arrays as
//Basis Universal UASTC in KTX2, one 2D-array file per map, mips baked in.
//
//WHY. The runtime keeps every terrain material in four texture arrays, one layer per material. As
//RGBA8 that is 4 bytes per texel, so 30 materials at 2048² are ~2 GB of colour data with mips, and
//the driver pages it. UASTC transcodes at load to BC7 (desktop) or ASTC 4x4 (mobile), 1 byte per
//texel, so the same three arrays become ~640 MB (and 470 MB with the R8 height array beside them).
//
//WHO RASTERIZES. Not this file. The editor's compile (editor/src/compile.js bakeMaterialArrays)
//draws every layer through MaterialLibrary._rasterizeLayer, the very function the runtime's PNG
//path uses (rescale, neutral fills, DX→GL flip, ORM routing), and posts the raw RGBA here. So a
//KTX2 layer and the PNG fallback start from the same pixels and differ only by the codec.
//
//THE ENCODER IS OPTIONAL. Whichever of these is installed is used, first that works wins:
//  basisu       Binomial's encoder (https://github.com/BinomialLLC/basis_universal), v1.16+
//  toktx        KTX-Software 4.x   (https://github.com/KhronosGroup/KTX-Software)
//  ktx create   KTX-Software 4.3+
//ALAND_KTX2_ENCODER=<path or name> forces one (its name decides which command line it gets:
//"basisu", "toktx" or "ktx"). With none installed the compile ships today's PNGs and the runtime
//builds RGBA8 arrays from them, so a machine without the tool still produces a working world.
//
//Per map:
//  albedo  UASTC, sRGB (sRGB mip filtering, and the file's transfer function says sRGB so the
//          runtime samples it through an sRGB format)
//  normal  UASTC, linear, the encoders' normal-map tuning, mips renormalized; RGB layout kept,
//          so terrain.frag samples it exactly as it samples the RGBA8 array. No RDO, never ETC1S.
//  orm     UASTC, linear
//  height  not here: it stays uncompressed (R8, or RGBA8 when emissive), rasterized at load from
//          its PNG, because getDisplacementAt reproduces the drawn relief from its exact bytes.
//
//Encoded files are cached in <project>/.dist-cache/ktx2/ by the hash of their input layers and
//settings, so a second compile of unchanged materials costs nothing.
//
//CLI (for a dist/ outside the editor, or to try an encoder):
//  node editor/scripts/bake-ktx2.mjs --probe
//  node editor/scripts/bake-ktx2.mjs --map albedo --out albedo.ktx2 layer0.png layer1.png ...
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {fileURLToPath} from 'node:url';

export const VERSION = 2;   //bump to invalidate every cached .ktx2 when the encoding changes
export const MAPS = ['albedo', 'normal', 'orm'];

//What each map asks of the codec. `srgb` decides both the mip filtering and the transfer function
//written into the file (the runtime reads it back: albedo samples as sRGB, the others linear).
export const MAP_SETTINGS = {
  albedo: {srgb: true,  normal: false, rdo: true},
  //+1 UASTC level for normals: measured ~8% less angular error on rough normal maps for ~2.4x the
  //encode time of that one map (and the cache makes it a first-compile cost only).
  normal: {srgb: false, normal: true,  rdo: false, levelBoost: 1},
  orm:    {srgb: false, normal: false, rdo: true}
};
export const DEFAULTS = {uastcLevel: 2, rdoLambda: 1.0, zstdLevel: 9, etc1sQuality: 255, mode: 'balanced'};

//THE PROJECT'S "Texture compression" SETTING (settings.compression.textures in the .aland; see
//editor/src/project-file.js). Both Basis modes end up as BC7 / ASTC on the GPU, a quarter of RGBA8;
//they differ in what they cost to DOWNLOAD and how close they stay to the original. Measured on ten
//real textures (three.js's DamagedHelmet PBR set and others), against today's WebP:
//  small     ETC1S everywhere                 ≈1× the WebP download; colour 3-5 dB softer, normal
//                                             maps blocky, very fine detail (grass) smears
//  balanced  ETC1S, but UASTC normal maps     ≈1.4-1.6×; normals keep full quality
//  quality   UASTC everywhere                 ≈5× (UASTC is fixed-rate: 16 bytes a 4x4 block, and
//                                             zstd/RDO claw back only part of it); as good as the
//                                             originals or better
//('off', the fourth choice, never reaches this file: the compile skips the pass.)
export const MODES = ['small', 'balanced', 'quality'];
export function codecFor(mode, map) {
  if (mode === 'quality') return 'uastc';
  if (mode === 'small') return 'etc1s';
  return map === 'normal' ? 'uastc' : 'etc1s';
}

//--- running tools -------------------------------------------------------------------------------
function run(cmd, args, opts) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, args, Object.assign({stdio: ['ignore', 'pipe', 'pipe']}, opts || {})); }
    catch (e) { resolve({code: -1, out: '', err: String(e && e.message || e), missing: true}); return; }
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; if (out.length > 65536) out = out.slice(-32768); });
    p.stderr.on('data', (d) => { err += d; if (err.length > 65536) err = err.slice(-32768); });
    p.on('error', (e) => resolve({code: -1, out, err: String(e && e.message || e), missing: e && e.code === 'ENOENT'}));
    p.on('close', (code) => resolve({code, out, err}));
  });
}

const kindOf = (cmd) => {
  const b = path.basename(String(cmd)).toLowerCase().replace(/\.exe$/, '');
  return b === 'ktx' ? 'ktx' : b === 'toktx' ? 'toktx' : 'basisu';
};

//Which encoders are here, in the order they will be tried. [{kind, cmd, version}]
export async function probe() {
  const forced = process.env.ALAND_KTX2_ENCODER;
  //`ktx create` before `toktx`: it is KTX-Software's maintained tool, and the only one of the two
  //that can wrap mip filtering around the edge of a tiling texture (see commandLine).
  const cands = forced ? [forced] : ['basisu', 'ktx', 'toktx'];
  const found = [];
  for (const cmd of cands) {
    const kind = kindOf(cmd);
    const r = await run(cmd, kind === 'basisu' ? ['-version'] : ['--version']);
    if (r.missing) continue;
    const text = (r.out + '\n' + r.err);
    //basisu prints its banner and exits non-zero on some builds; a banner is enough.
    const v = /v?(\d+\.\d+(?:\.\d+)?)/.exec(text);
    if (r.code !== 0 && !v) continue;
    found.push({kind, cmd, version: v ? v[1] : '?'});
  }
  return found;
}

//--- PNG writing (RGB, 8-bit, no dependencies) ----------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
//`rgba` is w*h*4; the alpha channel is dropped (no terrain shader reads it). The colour space is
//written into the file (sRGB chunk, or gAMA 1.0 for linear data) so every encoder reads it right.
export function encodePng(rgba, w, h, srgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0, o = 0, i = 0; y < h; y++) {
    raw[o++] = 0;   //filter: none
    for (let x = 0; x < w; x++, i += 4) { raw[o++] = rgba[i]; raw[o++] = rgba[i + 1]; raw[o++] = rgba[i + 2]; }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const cs = srgb ? chunk('sRGB', Buffer.from([0])) : chunk('gAMA', (() => { const b = Buffer.alloc(4); b.writeUInt32BE(100000, 0); return b; })());
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), cs,
    chunk('IDAT', zlib.deflateSync(raw, {level: 1})),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

//--- KTX2 header check ----------------------------------------------------------------------------
//Enough of the container to refuse a file the runtime could not use: the identifier, a 2D array
//of the expected size and depth, a mip chain, and Basis UASTC (DFD colour model 166) data.
const KTX2_ID = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
export function readKtx2Header(buf) {
  if (buf.length < 80 || !buf.subarray(0, 12).equals(KTX2_ID)) return null;
  const u32 = (o) => buf.readUInt32LE(o);
  const h = {
    vkFormat: u32(12), typeSize: u32(16), pixelWidth: u32(20), pixelHeight: u32(24), pixelDepth: u32(28),
    layerCount: u32(32), faceCount: u32(36), levelCount: u32(40), supercompression: u32(44)
  };
  const dfdOff = u32(48);
  if (dfdOff && dfdOff + 16 <= buf.length) {
    //dfdTotalSize(4) then the basic block: vendor/type(4) versionNumber/descriptorBlockSize(4)
    //colorModel(1) colorPrimaries(1) transferFunction(1) flags(1)
    h.colorModel = buf[dfdOff + 12];
    h.transfer = buf[dfdOff + 14];
  }
  return h;
}
export function checkKtx2(buf, want) {
  const h = readKtx2Header(buf);
  if (!h) return 'not a KTX2 file';
  if (h.pixelWidth !== want.w || h.pixelHeight !== want.h) return 'size ' + h.pixelWidth + 'x' + h.pixelHeight + ', expected ' + want.w + 'x' + want.h;
  if (h.layerCount !== want.layers) return h.layerCount + ' layers, expected ' + want.layers + ' (did the encoder build an array?)';
  if (h.faceCount !== 1 || h.pixelDepth !== 0) return 'not a 2D texture';
  if (h.levelCount < 2 && Math.max(want.w, want.h) > 1) return 'no mip chain';
  //DFD colour model: 166 = UASTC, 163 = ETC1S (BasisLZ).
  const model = want.codec === 'etc1s' ? 163 : 166;
  if (h.colorModel !== model) return 'not ' + (model === 163 ? 'ETC1S' : 'UASTC') + ' (DFD colour model ' + h.colorModel + ')';
  if (want.srgb !== undefined && ((h.transfer === 2) !== !!want.srgb)) return 'transfer function ' + h.transfer + ', expected ' + (want.srgb ? 'sRGB (2)' : 'linear (1)');
  return null;
}

//--- command lines ---------------------------------------------------------------------------------
//`inputs` are the layer PNGs in layer order, all w x h. `o.single`: ONE plain 2D texture (an
//object's texture, KHR_texture_basisu) instead of an array.
export function commandLine(tool, map, inputs, out, o) {
  const s = MAP_SETTINGS[map];
  o = Object.assign({}, DEFAULTS, o || {});
  const etc1s = o.codec === 'etc1s';
  const rdo = s.rdo && o.rdoLambda > 0 && !etc1s;
  const level = Math.max(0, Math.min(4, (o.uastcLevel | 0) + (s.levelBoost || 0)));
  const q = String(Math.max(1, Math.min(255, o.etc1sQuality | 0)));
  if (tool.kind === 'basisu') {
    const a = etc1s ? ['-ktx2', '-q', q, '-comp_level', '2', '-mipmap']
                    : ['-ktx2', '-uastc', '-uastc_level', String(level), '-ktx2_zstandard_level', String(o.zstdLevel), '-mipmap'];
    if (!o.single) a.push('-tex_type', '2darray', '-tex_array');
    if (rdo) a.push('-uastc_rdo_l', String(o.rdoLambda));
    if (s.normal) a.push('-normal_map', '-mip_renorm');
    else if (!s.srgb) a.push('-linear');
    else a.push('-mip_srgb');
    a.push('-output_file', out, ...inputs);
    return a;
  }
  if (tool.kind === 'toktx') {
    const a = ['--t2'].concat(etc1s ? ['--encode', 'etc1s', '--qlevel', q, '--clevel', '2']
                                    : ['--encode', 'uastc', '--uastc_quality', String(level), '--zcmp', String(o.zstdLevel)],
               //NO `--wmode`: toktx 4.4.2 lists it in --help but its parser rejects it (prints usage,
               //exit 1, with any value and any spelling). With it here, every bake on a machine with
               //only toktx/ktx failed and the build silently shipped uncompressed PNG/WebP
               //(perf-report-2026-12-05.md §1). Its mips clamp at the edge instead of wrapping.
               ['--genmipmap', '--target_type', 'RGB', '--assign_oetf', s.srgb ? 'srgb' : 'linear']);
    if (!o.single) a.push('--layers', String(inputs.length));
    if (rdo) a.push('--uastc_rdo_l', String(o.rdoLambda));
    //No `--normalize` for normal maps: measured on check-runtime's normals (toktx and ktx 4.4.2
  //alike) it cost 13 dB of PSNR (24.1 vs 37.4 dB) and a little angle (1.81 vs 1.76 deg), and
  //the shaders renormalize after sampling anyway.
    a.push(out, ...inputs);
    return a;
  }
  //ktx create (KTX-Software 4.3+)
  const a = ['create', '--format', s.srgb ? 'R8G8B8_SRGB' : 'R8G8B8_UNORM'].concat(
             etc1s ? ['--encode', 'basis-lz', '--qlevel', q, '--clevel', '2']
                   : ['--encode', 'uastc', '--uastc-quality', String(level), '--zstd', String(o.zstdLevel)],
             //`wrap`, not `repeat`: ktx 4.4.2 accepts only wrap | reflect | clamp and fails the whole
             //encode on anything else.
             ['--generate-mipmap', '--mipmap-wrap', 'wrap', '--assign-tf', s.srgb ? 'srgb' : 'linear']);
  if (!o.single) a.push('--layers', String(inputs.length));
  if (rdo) a.push('--uastc-rdo', '--uastc-rdo-l', String(o.rdoLambda));
  //No `--normalize` for normal maps: measured on check-runtime's normals (toktx and ktx 4.4.2
  //alike) it cost 13 dB of PSNR (24.1 vs 37.4 dB) and a little angle (1.81 vs 1.76 deg), and
  //the shaders renormalize after sampling anyway.
  a.push(...inputs, out);
  return a;
}

//Encode one map's layers with the first tool that produces a file passing checkKtx2.
//Returns {tool, bytes} or throws with every tool's reason.
export async function encodeMap(tools, map, inputs, out, want, o) {
  const reasons = [];
  for (const tool of tools) {
    const part = out + '.part';
    await fs.rm(part, {force: true});
    const args = commandLine(tool, map, inputs, part, o);
    const r = await run(tool.cmd, args);
    if (r.code !== 0) { reasons.push(tool.kind + ': exit ' + r.code + ' ' + (r.err || r.out).trim().slice(-400)); continue; }
    let buf;
    try { buf = await fs.readFile(part); } catch (e) { reasons.push(tool.kind + ': wrote no file'); continue; }
    const bad = checkKtx2(buf, Object.assign({srgb: MAP_SETTINGS[map].srgb, codec: (o && o.codec) || 'uastc'}, want));
    if (bad) { reasons.push(tool.kind + ': ' + bad); await fs.rm(part, {force: true}); continue; }
    await fs.rename(part, out);
    return {tool: tool.kind + ' ' + tool.version, bytes: buf.length};
  }
  throw new Error(map + ': no encoder produced a usable KTX2 — ' + (reasons.join(' | ') || 'none installed'));
}

//--- the editor's side: layers in, arrays out ----------------------------------------------------
//Layers arrive one request at a time (raw RGBA, w*h*4) and are written as PNGs into a job folder,
//their hash in the name so the bake can decide "cached" without reading them again.
export async function writeLayer(jobDir, map, layer, w, h, rgba) {
  if (!MAP_SETTINGS[map]) throw new Error('unknown map ' + map);
  if (rgba.length !== w * h * 4) throw new Error('layer is ' + rgba.length + ' bytes, expected ' + (w * h * 4));
  await fs.mkdir(jobDir, {recursive: true});
  const sha = createHash('sha1').update(rgba).digest('hex').slice(0, 16);
  const name = map + '_' + String(layer).padStart(4, '0') + '_' + w + 'x' + h + '_' + sha + '.png';
  //A re-sent layer replaces the earlier one.
  for (const f of await fs.readdir(jobDir)) {
    if (f.startsWith(map + '_' + String(layer).padStart(4, '0') + '_')) await fs.rm(path.join(jobDir, f), {force: true});
  }
  await fs.writeFile(path.join(jobDir, name), encodePng(rgba, w, h, MAP_SETTINGS[map].srgb));
  return {sha};
}

//Bake every map of a job into destDir/<map>.ktx2. spec = {layers, w, h, settings}. Returns
//{ok:true, tool, files:{map:{bytes, cached}}} — or throws, and the compile ships PNGs instead.
export async function bakeJob({jobDir, destDir, cacheDir, spec, onProgress}) {
  const tools = await probe();
  if (!tools.length) throw new Error('no KTX2 encoder installed (basisu, toktx or ktx)');
  const files = await fs.readdir(jobDir);
  const o = Object.assign({}, DEFAULTS, spec.settings || {});
  await fs.mkdir(destDir, {recursive: true});
  await fs.mkdir(cacheDir, {recursive: true});
  const result = {ok: true, tools: tools.map((t) => t.kind + ' ' + t.version), files: {}};
  for (let mi = 0; mi < MAPS.length; mi++) {
    const map = MAPS[mi];
    const inputs = [], shas = [];
    for (let k = 0; k < spec.layers; k++) {
      const pre = map + '_' + String(k).padStart(4, '0') + '_' + spec.w + 'x' + spec.h + '_';
      const f = files.find((x) => x.startsWith(pre));
      if (!f) throw new Error(map + ' layer ' + k + ' was never sent');
      inputs.push(path.join(jobDir, f));
      shas.push(f.slice(pre.length, -4));
    }
    const om = Object.assign({}, o, {codec: codecFor(o.mode, map)});
    const key = createHash('sha1').update(JSON.stringify([VERSION, map, spec.w, spec.h, om, MAP_SETTINGS[map], shas])).digest('hex');
    const hit = path.join(cacheDir, key + '.ktx2');
    const dest = path.join(destDir, map + '.ktx2');
    if (onProgress) onProgress(mi, MAPS.length, map);
    let cached = false, tool = null, bytes = 0;
    try { await fs.copyFile(hit, dest + '.part'); await fs.rename(dest + '.part', dest); cached = true; bytes = (await fs.stat(dest)).size; }
    catch (e) { /* miss */ }
    if (!cached) {
      const r = await encodeMap(tools, map, inputs, dest, {w: spec.w, h: spec.h, layers: spec.layers}, om);
      tool = r.tool; bytes = r.bytes;
      await fs.copyFile(dest, hit);
    }
    const sha = createHash('sha1').update(await fs.readFile(dest)).digest('hex').slice(0, 12);
    result.files[map] = {bytes, cached, tool, codec: om.codec, sha};
  }
  if (onProgress) onProgress(MAPS.length, MAPS.length, 'done');
  return result;
}

//--- one image: an object's texture ------------------------------------------------------------------
//Objects (GLB-embedded textures and the Materials tab's loose maps) are plain 2D textures, one file
//each. Their bytes can be PNG, JPEG or WebP, at any size a user imported (4K, 8K, a 16K mountain),
//so ffmpeg — which the size pass already needs (editor/optimize-dist.mjs) — decodes them to raw
//RGBA at the shipped size. The encode is the same UASTC as the terrain's.
//
//ONLY OPAQUE TEXTURES. A texture with real transparency is refused (`skip: 'alpha'`) and ships as
//it does today: the runtime decides cutout vs blend from its pixels (ObjectMaterial._alphaHistogram)
//and builds coverage-preserving mips for foliage (prepareCutoutTexture), and neither can read a
//compressed texture. Opaque is everything else: rock, bark, metal, wood, normal and ORM maps.
function ffmpegRun(args, wantStdout) {
  return new Promise((resolve, reject) => {
    let p;
    try { p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], {stdio: ['ignore', 'pipe', 'pipe']}); }
    catch (e) { reject(e); return; }
    const out = []; let err = '';
    p.stdout.on('data', (d) => { if (wantStdout) out.push(d); });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => code === 0 ? resolve(Buffer.concat(out)) : reject(new Error('ffmpeg: ' + err.trim().slice(-300))));
  });
}
async function imageSize(file) {
  const r = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]);
  const m = /(\d+),(\d+)/.exec(r.out || '');
  if (r.code !== 0 || !m) throw new Error('cannot read image size' + (r.err ? ': ' + r.err.trim().slice(-200) : ''));
  return {w: +m[1], h: +m[2]};
}
//The shipped size: at most maxTex on the long edge (never up), aspect kept, each edge a multiple of 4
//(whole compressed blocks, so every mip level of BC7/ASTC is legal).
export function shippedSize(w, h, maxTex) {
  const s = Math.min(1, (maxTex || 2048) / Math.max(w, h));
  const snap = (v) => Math.max(4, Math.floor(v * s / 4) * 4);
  return {w: snap(w), h: snap(h)};
}

//Encode one image file. map: 'albedo' (sRGB), 'normal', 'orm' (linear data) — any texture that is
//not a normal map can take 'albedo' or 'orm' by colour space. opts: { maxTex, flipY, tools,
//cacheDir, settings, tmpDir }. flipY: store the image bottom row first, for a texture the runtime
//loads with THREE.Texture's default flipY = true (a compressed texture cannot be flipped on upload).
//Returns {buf, w, h, tool, cached} or {skip: 'alpha' | 'no-encoder' | 'decode: ...'}.
export async function encodeImage(file, map, opts) {
  opts = opts || {};
  const tools = opts.tools || await probe();
  if (!tools.length) return {skip: 'no-encoder'};
  let size, raw;
  try {
    size = await imageSize(file);
    const t = shippedSize(size.w, size.h, opts.maxTex);
    const vf = ['scale=' + t.w + ':' + t.h + ':flags=lanczos'];
    if (opts.flipY) vf.push('vflip');
    raw = await ffmpegRun(['-i', file, '-vf', vf.join(','), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], true);
    if (raw.length !== t.w * t.h * 4) throw new Error('decoded ' + raw.length + ' bytes, expected ' + (t.w * t.h * 4));
    size = t;
  } catch (e) { return {skip: 'decode: ' + (e.message || e)}; }
  for (let i = 3; i < raw.length; i += 4) if (raw[i] < 250) return {skip: 'alpha'};
  const o0 = Object.assign({}, DEFAULTS, opts.settings || {});
  const o = Object.assign(o0, {single: true, codec: codecFor(opts.mode || o0.mode, map)});
  const key = createHash('sha1').update(JSON.stringify([VERSION, 'img', map, size.w, size.h, o, MAP_SETTINGS[map]]))
    .update(raw).digest('hex');
  if (opts.cacheDir) {
    try { const buf = await fs.readFile(path.join(opts.cacheDir, key + '.ktx2')); return {buf, w: size.w, h: size.h, cached: true}; }
    catch (e) { /* miss */ }
  }
  const tmp = await fs.mkdtemp(path.join(opts.tmpDir || os.tmpdir(), 'aland-ktx2img-'));
  try {
    const png = path.join(tmp, 'in.png'), out = path.join(tmp, 'out.ktx2');
    await fs.writeFile(png, encodePng(raw, size.w, size.h, MAP_SETTINGS[map].srgb));
    const r = await encodeMap(tools, map, [png], out, {w: size.w, h: size.h, layers: 0}, o);
    const buf = await fs.readFile(out);
    if (opts.cacheDir) { await fs.mkdir(opts.cacheDir, {recursive: true}); await fs.writeFile(path.join(opts.cacheDir, key + '.ktx2'), buf); }
    return {buf, w: size.w, h: size.h, tool: r.tool, cached: false, codec: o.codec};
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
}

//--- CLI ---------------------------------------------------------------------------------------------
async function cli(argv) {
  if (argv.includes('--probe')) {
    const t = await probe();
    console.log(t.length ? t.map((x) => x.kind + ' ' + x.version + ' (' + x.cmd + ')').join('\n') : 'no KTX2 encoder found (basisu, toktx or ktx)');
    process.exit(t.length ? 0 : 1);
  }
  const at = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const map = at('--map'), out = at('--out');
  const inputs = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--map' && argv[i - 1] !== '--out');
  if (!MAP_SETTINGS[map] || !out || !inputs.length) {
    console.error('usage: bake-ktx2.mjs --probe | --map albedo|normal|orm --out file.ktx2 layer0.png [layer1.png ...]');
    process.exit(2);
  }
  //Sizes come from the first PNG's IHDR; every layer must match it.
  const head = await fs.readFile(inputs[0]);
  const w = head.readUInt32BE(16), h = head.readUInt32BE(20);
  const r = await encodeMap(await probe(), map, inputs, out, {w, h, layers: inputs.length});
  console.log(out + ': ' + inputs.length + ' layers ' + w + 'x' + h + ', ' + (r.bytes / 1e6).toFixed(1) + ' MB, ' + r.tool);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  cli(process.argv.slice(2)).catch((e) => { console.error(e.message || e); process.exit(1); });
}
