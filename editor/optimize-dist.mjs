//Compile Land's size pass: re-encode the heavy assets on their way into dist/.
//
//  sound  WAV/FLAC → Ogg Opus. Already-lossy files (mp3, ogg, m4a) are copied as they are:
//         re-encoding them saves little and stacks a second generation of loss on the first.
//  glb    every embedded texture is scaled down to `maxTex` px (never up) and re-encoded as
//         WebP, stored with EXT_texture_webp. Geometry is left alone: in a measured world the
//         textures were ~80% of a model's bytes.
//
//  ktx2   (with a KTX2 encoder installed, editor/scripts/bake-ktx2.mjs) every OPAQUE texture of a
//         GLB is also re-encoded as Basis UASTC and stored with KHR_texture_basisu, so the visitor's
//         GPU holds it as BC7/ASTC: a quarter of the RGBA8 it decodes PNG/JPEG/WebP into. The GLB
//         without them (the WebP one above) ships beside it as <name>-fallback.glb, which the
//         runtime loads only when KTX2 cannot be used. A Materials-tab map (kind 'texture') is
//         copied as it is and gets a <file>.ktx2 beside it. Textures with real transparency are
//         left alone: the runtime reads their pixels to decide cutouts and build foliage mips.
//
//The authoring files in the project are NEVER touched; only the dist copy is smaller. Results are
//cached in <project>/.dist-cache keyed by the source's size + mtime + settings, so a second
//compile only re-encodes what changed. ffmpeg does all the pixel and audio work (no npm deps).
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as ktx2 from './scripts/bake-ktx2.mjs';

const VERSION = 2;   //bump to invalidate every cached result when the encoding changes
export const LOSSLESS_AUDIO = new Set(['.wav', '.flac', '.aif', '.aiff']);

//At most this many ffmpeg processes at once, however many requests the browser fires.
let running = 0;
const waiting = [];
async function slot() {
  if (running >= Math.max(2, Math.min(4, os.cpus().length >> 1))) await new Promise((r) => waiting.push(r));
  running++;
}
function release() { running--; const n = waiting.shift(); if (n) n(); }

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {stdio: ['ignore', 'ignore', 'pipe']});
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => code === 0 ? resolve() : reject(new Error('ffmpeg: ' + err.trim().slice(-300))));
  });
}
async function ff(args) { await slot(); try { await ffmpeg(args); } finally { release(); } }

//Is ffmpeg here, and which? null when it is not on the PATH. Compile Land asks before copying, so
//"the size pass is off" names its real cause instead of being discovered one failed file at a time.
export function ffmpegVersion() {
  return new Promise((resolve) => {
    let p, out = '';
    try { p = spawn('ffmpeg', ['-hide_banner', '-version'], {stdio: ['ignore', 'pipe', 'ignore']}); }
    catch (e) { resolve(null); return; }
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve(null));
    p.on('close', (code) => { const m = /ffmpeg version (\S+)/.exec(out); resolve(code === 0 ? (m ? m[1] : '?') : null); });
  });
}

async function transcodeSound(src, out, o) {
  await ff(['-i', src, '-vn', '-c:a', 'libopus', '-b:a', (o.soundKbps || 96) + 'k', '-vbr', 'on', '-f', 'ogg', out]);
}

//--- GLB ---------------------------------------------------------------------------------------
function parseGlb(buf) {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) return null;
  const jl = buf.readUInt32LE(12);
  const json = JSON.parse(buf.slice(20, 20 + jl).toString('utf8'));
  let bin = null, off = 20 + jl;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32LE(off), type = buf.readUInt32LE(off + 4);
    if (type === 0x004e4942 && !bin) bin = buf.slice(off + 8, off + 8 + len);
    off += 8 + len;
  }
  return {json, bin};
}
function writeGlb(json, bin) {
  const pad = (b, fill) => { const n = (4 - (b.length % 4)) % 4; return n ? Buffer.concat([b, Buffer.alloc(n, fill)]) : b; };
  const j = pad(Buffer.from(JSON.stringify(json), 'utf8'), 0x20), b = pad(bin, 0);
  const head = Buffer.alloc(12); head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + 8 + j.length + 8 + b.length, 8);
  const ch = (len, type) => { const h = Buffer.alloc(8); h.writeUInt32LE(len, 0); h.writeUInt32LE(type, 4); return h; };
  return Buffer.concat([head, ch(j.length, 0x4e4f534a), j, ch(b.length, 0x004e4942), b]);
}

async function shrinkGlb(src, out, o, tmp) {
  const g = parseGlb(await fs.readFile(src));
  const maxTex = o.maxTex || 2048, q = o.webpQuality || 82;
  if (!g || !g.bin || !g.json.images || !g.json.images.length || (g.json.buffers || []).length !== 1) { await fs.copyFile(src, out); return false; }
  const J = g.json, views = J.bufferViews;

  //Normal maps suffer most from lossy coding, so they get a higher quality than colour maps.
  const normalImg = new Set();
  (J.materials || []).forEach((m) => {
    const t = m.normalTexture && J.textures && J.textures[m.normalTexture.index];
    if (t && t.source != null) normalImg.add(t.source);
  });

  const newBytes = new Map();   //bufferView index → replacement bytes
  const converted = new Set();  //image indexes that became WebP
  for (let i = 0; i < J.images.length; i++) {
    const im = J.images[i];
    if (im.bufferView == null || im.mimeType === 'image/webp') continue;
    const v = views[im.bufferView], raw = g.bin.slice(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength);
    const inF = path.join(tmp, i + (im.mimeType === 'image/jpeg' ? '.jpg' : '.png')), outF = path.join(tmp, i + '.webp');
    await fs.writeFile(inF, raw);
    try {
      await ff(['-i', inF, '-vf', `scale='min(${maxTex},iw)':'min(${maxTex},ih)':force_original_aspect_ratio=decrease:flags=lanczos`,
                '-c:v', 'libwebp', '-quality', String(normalImg.has(i) ? Math.max(q, 92) : q), '-f', 'webp', outF]);
      const w = await fs.readFile(outF);
      if (w.length < raw.length) { newBytes.set(im.bufferView, w); converted.add(i); }
    } catch (e) { /* an image ffmpeg cannot read keeps its original bytes */ }
  }
  if (!converted.size) { await fs.copyFile(src, out); return false; }

  const bin = repack(J, g.bin, newBytes);
  converted.forEach((i) => { J.images[i].mimeType = 'image/webp'; });
  (J.textures || []).forEach((t) => {
    if (t.source != null && converted.has(t.source)) {
      t.extensions = Object.assign({}, t.extensions, {EXT_texture_webp: {source: t.source}});
      delete t.source;
    }
  });
  for (const k of ['extensionsUsed', 'extensionsRequired']) {
    J[k] = Array.from(new Set((J[k] || []).concat('EXT_texture_webp')));
  }
  await fs.writeFile(out, writeGlb(J, bin));
  return true;
}

//Rebuild the single binary buffer, every view re-packed 4-byte aligned in its original order.
function repack(J, srcBin, newBytes) {
  const parts = []; let pos = 0;
  J.bufferViews.forEach((v, idx) => {
    const bytes = newBytes.get(idx) || srcBin.slice(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength);
    const start = pos; parts.push(bytes); pos += bytes.length;
    const padN = (4 - (pos % 4)) % 4; if (padN) { parts.push(Buffer.alloc(padN)); pos += padN; }
    v.byteOffset = start; v.byteLength = bytes.length;
  });
  J.buffers[0].byteLength = pos;
  return Buffer.concat(parts);
}

//--- GLB → KHR_texture_basisu ------------------------------------------------------------------
//What each image is FOR decides how it is encoded: a normal map with the normal-map tuning, colour
//(base colour, emissive) as sRGB, everything else as linear data. An image used in a way this does
//not recognise (an extension's slot), or as both colour and data, is left as it is.
function imageUsage(J) {
  const use = new Map();   //image index → Set of 'albedo' | 'normal' | 'orm' | 'other'
  const srcOf = (ti) => {
    const t = J.textures && J.textures[ti];
    if (!t) return null;
    if (t.source != null) return t.source;
    const ex = t.extensions || {};
    for (const k of ['EXT_texture_webp', 'KHR_texture_basisu', 'EXT_texture_avif']) if (ex[k] && ex[k].source != null) return ex[k].source;
    return null;
  };
  const mark = (info, kind) => {
    if (!info || info.index == null) return;
    const src = srcOf(info.index);
    if (src == null) return;
    (use.get(src) || use.set(src, new Set()).get(src)).add(kind);
  };
  (J.materials || []).forEach((m) => {
    const pbr = m.pbrMetallicRoughness || {};
    mark(pbr.baseColorTexture, 'albedo');
    mark(m.emissiveTexture, 'albedo');
    mark(m.normalTexture, 'normal');
    mark(m.occlusionTexture, 'orm');
    mark(pbr.metallicRoughnessTexture, 'orm');
    //Anything an extension points at: recorded so the image is left alone.
    const walk = (o) => { if (!o || typeof o !== 'object') return; if (typeof o.index === 'number') mark(o, 'other'); Object.values(o).forEach(walk); };
    walk(m.extensions);
  });
  return use;
}
function codecFor(kinds) {
  if (!kinds || !kinds.size || kinds.has('other')) return null;
  if (kinds.has('normal')) return kinds.size === 1 ? 'normal' : null;
  if (kinds.has('albedo') && kinds.has('orm')) return null;
  return kinds.has('albedo') ? 'albedo' : 'orm';
}

//The KTX2 variant of a GLB, from the ORIGINAL image bytes (never from the WebP: one generation of
//loss, not two). Returns the GLB bytes and how many images became KTX2, or null when none did.
async function ktx2Glb(src, o, tmp, cacheDir, tools) {
  const g = parseGlb(await fs.readFile(src));
  if (!g || !g.bin || !g.json.images || !g.json.images.length || (g.json.buffers || []).length !== 1) return null;
  const J = g.json, views = J.bufferViews, use = imageUsage(J);
  const newBytes = new Map(), done = new Set(), skipped = {};
  for (let i = 0; i < J.images.length; i++) {
    const im = J.images[i];
    const map = codecFor(use.get(i));
    if (im.bufferView == null || im.mimeType === 'image/ktx2' || !map) { if (!map) skipped.usage = (skipped.usage || 0) + 1; continue; }
    const v = views[im.bufferView], raw = g.bin.slice(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength);
    const f = path.join(tmp, 'k' + i + '.img');
    await fs.writeFile(f, raw);
    const r = await ktx2.encodeImage(f, map, {maxTex: o.maxTex || 2048, tools, cacheDir, settings: o.ktx2Settings, mode: o.ktx2Mode, tmpDir: tmp});
    if (r.skip) { skipped[r.skip.split(':')[0]] = (skipped[r.skip.split(':')[0]] || 0) + 1; continue; }
    newBytes.set(im.bufferView, r.buf); done.add(i);
  }
  if (!done.size) return {glb: null, converted: 0, skipped};
  done.forEach((i) => { J.images[i].mimeType = 'image/ktx2'; });
  (J.textures || []).forEach((t) => {
    let srcIdx = t.source;
    const ex = t.extensions || {};
    if (srcIdx == null && ex.EXT_texture_webp) srcIdx = ex.EXT_texture_webp.source;
    if (srcIdx == null || !done.has(srcIdx)) return;
    delete t.source;
    const nx = Object.assign({}, ex);
    delete nx.EXT_texture_webp;
    nx.KHR_texture_basisu = {source: srcIdx};
    t.extensions = nx;
  });
  //Required: the KTX2 images have no fallback INSIDE this file (that is the -fallback.glb).
  for (const k of ['extensionsUsed', 'extensionsRequired']) {
    J[k] = Array.from(new Set((J[k] || []).concat('KHR_texture_basisu')));
  }
  //EXT_texture_webp may no longer be used by anything.
  const stillWebp = (J.textures || []).some((t) => t.extensions && t.extensions.EXT_texture_webp);
  if (!stillWebp) for (const k of ['extensionsUsed', 'extensionsRequired']) {
    if (J[k]) { J[k] = J[k].filter((e) => e !== 'EXT_texture_webp'); if (!J[k].length) delete J[k]; }
  }
  return {glb: writeGlb(J, repack(J, g.bin, newBytes)), converted: done.size, skipped};
}

//The fallback's name beside a KTX2 GLB: objects/x/lod0.glb → objects/x/lod0-fallback.glb.
export function fallbackName(p) { return String(p).replace(/(\.glb)?$/i, '-fallback.glb'); }

//--- entry point ---------------------------------------------------------------------------------
//kind 'sound' | 'glb' | 'texture'. `src` and `dest` are absolute (the caller has already guarded
//them). Returns {bytesIn, bytesOut, optimized, cached, ktx2}. A file the pass does not apply to is
//copied. opts.ktx2 === false turns the KTX2 half off; opts.ktx2Mode is the asset's Texture
//compression ('small' | 'balanced' | 'quality', see bake-ktx2.mjs MODES).
export async function optimizeAsset({kind, src, dest, cacheDir, opts}) {
  let out;
  if (kind === 'texture') out = await textureAsset({src, dest, cacheDir, opts: opts || {}});
  else {
    out = await optimizeOne({kind, src, dest, cacheDir, opts});
    if (kind === 'glb') out.ktx2 = await glbKtx2({src, dest, cacheDir, opts: opts || {}});
  }
  //WHAT LANDED, by content: Compile Land versions every shipped URL by these (?b=<hash>), so a
  //rebuild only invalidates the files that actually changed.
  out.hash = await fileHash(dest);
  if (out.ktx2 && out.ktx2.converted > 0) {
    if (kind === 'glb') out.ktx2.fallbackHash = await fileHash(fallbackName(dest));
    if (kind === 'texture') out.ktx2.hash = await fileHash(dest + '.ktx2');
  }
  return out;
}

export async function fileHash(file) {
  try { return createHash('sha1').update(await fs.readFile(file)).digest('hex').slice(0, 12); }
  catch (e) { return null; }
}

//A GLB's KTX2 variant: on success the WebP GLB just written at `dest` moves to its -fallback name
//and the KTX2 one takes `dest`. On no encoder, or nothing worth converting, `dest` stays as it was.
async function glbKtx2({src, dest, cacheDir, opts}) {
  if (opts.ktx2 === false) return {converted: 0, reason: 'off'};
  const tools = await ktx2.probe();
  if (!tools.length) return {converted: 0, reason: 'no-encoder'};
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aland-ktx2glb-'));
  try {
    const r = await ktx2Glb(src, opts, tmp, path.join(cacheDir, 'ktx2'), tools);
    if (!r || !r.glb) return {converted: 0, skipped: r && r.skipped, reason: 'nothing-opaque'};
    const fb = fallbackName(dest);
    await fs.rm(fb, {force: true});
    await fs.rename(dest, fb);
    await fs.writeFile(dest + '.part', r.glb);
    await fs.rename(dest + '.part', dest);
    return {converted: r.converted, skipped: r.skipped, bytes: r.glb.length, fallbackBytes: (await fs.stat(fb)).size};
  } catch (e) {
    return {converted: 0, reason: 'failed: ' + (e.message || e)};
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
}

//A Materials-tab map: the original is copied unchanged, and an opaque one also gets <dest>.ktx2,
//encoded upside down (the runtime loads these with flipY, which a compressed texture cannot do).
async function textureAsset({src, dest, cacheDir, opts}) {
  const st = await fs.stat(src);
  await fs.mkdir(path.dirname(dest), {recursive: true});
  await fs.copyFile(src, dest + '.part');
  await fs.rename(dest + '.part', dest);
  const res = {bytesIn: st.size, bytesOut: st.size, optimized: false, cached: false, ktx2: {converted: 0}};
  const k = dest + '.ktx2';
  await fs.rm(k, {force: true});
  if (opts.ktx2 === false) { res.ktx2.reason = 'off'; return res; }
  const map = ['albedo', 'normal', 'orm'].indexOf(opts.map) >= 0 ? opts.map : null;
  if (!map) { res.ktx2.reason = 'usage'; return res; }
  //The original is already in place, so an encoder failure costs this map its .ktx2 and nothing else.
  let r;
  try { r = await ktx2.encodeImage(src, map, {maxTex: opts.maxTex || 2048, flipY: true, cacheDir: path.join(cacheDir, 'ktx2'), settings: opts.ktx2Settings, mode: opts.ktx2Mode}); }
  catch (e) { res.ktx2.reason = 'failed: ' + String((e && e.message) || e).slice(0, 300); return res; }
  if (r.skip) { res.ktx2.reason = r.skip; return res; }
  await fs.writeFile(k + '.part', r.buf);
  await fs.rename(k + '.part', k);
  res.ktx2 = {converted: 1, bytes: r.buf.length, w: r.w, h: r.h, cached: !!r.cached};
  return res;
}

async function optimizeOne({kind, src, dest, cacheDir, opts}) {
  const st = await fs.stat(src);
  const ext = path.extname(src).toLowerCase();
  const apply = kind === 'glb' || (kind === 'sound' && LOSSLESS_AUDIO.has(ext));
  await fs.mkdir(path.dirname(dest), {recursive: true});
  const part = dest + '.part';
  let optimized = false, cached = false;
  if (!apply) {
    await fs.copyFile(src, part);
  } else {
    const key = createHash('sha1').update([VERSION, kind, src, st.size, st.mtimeMs, JSON.stringify(opts || {})].join('|')).digest('hex');
    const hit = path.join(cacheDir, key + (kind === 'sound' ? '.ogg' : '.glb'));
    try { await fs.copyFile(hit, part); cached = true; optimized = true; } catch (e) { /* miss */ }
    if (!cached) {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aland-opt-'));
      try {
        if (kind === 'sound') { await transcodeSound(src, part, opts || {}); optimized = true; }
        else optimized = await shrinkGlb(src, part, opts || {}, tmp);
      } finally { await fs.rm(tmp, {recursive: true, force: true}); }
      if (optimized) { await fs.mkdir(cacheDir, {recursive: true}); await fs.copyFile(part, hit); }
    }
  }
  await fs.rename(part, dest);
  return {bytesIn: st.size, bytesOut: (await fs.stat(dest)).size, optimized, cached};
}
