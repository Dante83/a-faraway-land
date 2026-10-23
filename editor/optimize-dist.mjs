//Compile Land's size pass: re-encode the heavy assets on their way into dist/.
//
//  sound  WAV/FLAC → Ogg Opus. Already-lossy files (mp3, ogg, m4a) are copied as they are:
//         re-encoding them saves little and stacks a second generation of loss on the first.
//  glb    every embedded texture is scaled down to `maxTex` px (never up) and re-encoded as
//         WebP, stored with EXT_texture_webp. Geometry is left alone: in a measured world the
//         textures were ~80% of a model's bytes.
//
//The authoring files in the project are NEVER touched; only the dist copy is smaller. Results are
//cached in <project>/.dist-cache keyed by the source's size + mtime + settings, so a second
//compile only re-encodes what changed. ffmpeg does all the pixel and audio work (no npm deps).
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const VERSION = 1;   //bump to invalidate every cached result when the encoding changes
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

  //Rebuild the single binary buffer, every view re-packed 4-byte aligned in its original order.
  const parts = []; let pos = 0;
  views.forEach((v, idx) => {
    const bytes = newBytes.get(idx) || g.bin.slice(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength);
    const start = pos; parts.push(bytes); pos += bytes.length;
    const padN = (4 - (pos % 4)) % 4; if (padN) { parts.push(Buffer.alloc(padN)); pos += padN; }
    v.byteOffset = start; v.byteLength = bytes.length;
  });
  J.buffers[0].byteLength = pos;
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
  await fs.writeFile(out, writeGlb(J, Buffer.concat(parts)));
  return true;
}

//--- entry point ---------------------------------------------------------------------------------
//kind 'sound' | 'glb'. `src` and `dest` are absolute (the caller has already guarded them).
//Returns {bytesIn, bytesOut, optimized, cached}. A file the pass does not apply to is copied.
export async function optimizeAsset({kind, src, dest, cacheDir, opts}) {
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
