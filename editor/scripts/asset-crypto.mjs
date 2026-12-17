//asset-crypto.mjs — Compile Land's "Encrypt object files" pass (Project Properties).
//
//WHAT IT IS FOR. A build ships third-party models (Fab, Sketchfab…) and their textures as plain
//files: anyone can open dist/objects/<id>/lod0.glb in a viewer. With the project setting on,
//every object file the build ships is stored encrypted, and the runtime decrypts it in memory
//(src/js/runtime/objects/AssetCrypto.js) with a key objects.json carries. A file saved out of
//the build on its own is noise; the model and the world ship as one thing.
//
//WHAT IT IS NOT: DRM. The key travels with the page, so anyone with devtools can still get the
//decrypted bytes (or read the GPU). It is a reasonable technical measure against casually
//lifting assets out of a build. That is all it claims to be.
//
//THE FILE FORMAT (all of it, so the runtime can be checked against this one description):
//
//   0  4  magic 'ALEN'
//   4  1  version (1)
//   5  1  flags: bit 0 = the plaintext was gzipped before encryption
//   6  2  reserved (0)
//   8 12  IV
//  20  …  AES-256-GCM ciphertext, 16-byte tag at the end; AAD = bytes 0..7 (the header)
//
//WHY GZIP FIRST. Ciphertext looks random, so the server's gzip/brotli can no longer shrink it.
//Meshopt geometry is DESIGNED to be gzipped afterwards (20-40% more), so encrypting the raw file
//would make builds bigger. Compressing first keeps the download the size it was. A file gzip
//barely shrinks (WebP, JPEG, zstd KTX2) is stored without it: flag clear, no decompression cost.
//
//WHY A DETERMINISTIC IV. With a random IV every compile changes every byte, so the content
//version (?b=<sha>) changes and every returning visitor downloads the whole world again. The IV
//is HMAC-SHA256(fileKey, plaintext) instead: the same file under the same key encrypts to the
//same bytes, compile after compile. GCM's one rule (never reuse an IV with DIFFERENT plaintext
//under one key) holds, because the IV is a function of the plaintext. This is the SIV idea.
//
//KEYS. The project's 32-byte master key lives in the .aland (settings.encryption.key), made once
//and never rotated, so recompiles keep their bytes. It never ships. Each asset gets its own key,
//HMAC-SHA256(master, 'a-land/asset-key/v1/' + id): the asset id for its models, collider and
//fallbacks, 'tex:' + name for a Materials-tab map and its .ktx2. objects.json lists those.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs/promises';

export const MAGIC = Buffer.from('ALEN', 'ascii');
export const VERSION = 1;
export const HEADER_BYTES = 8;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
export const FLAG_GZIP = 1;
const KEY_LABEL = 'a-land/asset-key/v1/';
//gzip must save at least this share of the file to be worth a decompress at load.
const GZIP_MIN_SAVING = 0.03;

export function isEncrypted(buf) {
  return !!buf && buf.length >= HEADER_BYTES + IV_BYTES + TAG_BYTES && buf.subarray(0, 4).equals(MAGIC);
}

export function newMasterKey() {
  return crypto.randomBytes(32).toString('base64');
}

//The per-asset key for `id`, from the project's master key (base64). Returns a 32-byte Buffer.
export function deriveKey(masterB64, id) {
  const master = Buffer.from(String(masterB64 || ''), 'base64');
  if (master.length !== 32) throw new Error('encryption key must be 32 bytes (base64)');
  return crypto.createHmac('sha256', master).update(KEY_LABEL + String(id), 'utf8').digest();
}

//The key that decrypts the dist file at `rel` (dist-relative): which asset it belongs to.
//  objects/textures/<name>[.ktx2]   → 'tex:<name>'
//  objects/<id>/<anything>          → '<id>'
//null for anything else (it is not an object file and is not encrypted).
export function keyIdFor(rel) {
  const p = String(rel).replace(/\?.*$/, '').replace(/\\/g, '/');
  let m = /^objects\/textures\/(.+?)(\.ktx2)?$/.exec(p);
  if (m) return 'tex:' + m[1];
  m = /^objects\/([^/]+)\/[^/]+$/.exec(p);
  return m ? m[1] : null;
}

export function encryptBuffer(plain, key) {
  if (!Buffer.isBuffer(plain)) plain = Buffer.from(plain);
  let body = plain, flags = 0;
  const gz = zlib.gzipSync(plain, {level: 9});
  if (gz.length < plain.length * (1 - GZIP_MIN_SAVING)) { body = gz; flags |= FLAG_GZIP; }
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header[4] = VERSION;
  header[5] = flags;
  const iv = crypto.createHmac('sha256', key).update(plain).digest().subarray(0, IV_BYTES);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(header);
  const ct = Buffer.concat([c.update(body), c.final()]);
  return Buffer.concat([header, iv, ct, c.getAuthTag()]);
}

//The inverse, for tests and tools. Throws on a wrong key or a changed byte (the GCM tag).
export function decryptBuffer(enc, key) {
  if (!isEncrypted(enc)) throw new Error('not an a-land encrypted file');
  if (enc[4] !== VERSION) throw new Error('unsupported encrypted file version ' + enc[4]);
  const header = enc.subarray(0, HEADER_BYTES);
  const iv = enc.subarray(HEADER_BYTES, HEADER_BYTES + IV_BYTES);
  const tag = enc.subarray(enc.length - TAG_BYTES);
  const ct = enc.subarray(HEADER_BYTES + IV_BYTES, enc.length - TAG_BYTES);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(header);
  d.setAuthTag(tag);
  const body = Buffer.concat([d.update(ct), d.final()]);
  return (header[5] & FLAG_GZIP) ? zlib.gunzipSync(body) : body;
}

function sha12(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);
}

//Encrypt dist files in place. `files` = [{abs, rel, id}]. A file already carrying the magic is
//left alone (never encrypted twice); a missing one is skipped (the copy failed, or the optional
//sibling — a -fallback.glb, a .ktx2 — was never made). Written to <file>.part and renamed, like
//every other dist write, so an interrupted pass never leaves half a file under the real name.
//Resolves {files: {rel: {hash, bytesIn, bytesOut, gzip}}, skipped: [rel]}.
export async function encryptFiles(masterB64, files) {
  const out = {files: {}, skipped: []};
  const keys = new Map();
  for (const f of files) {
    let raw;
    try { raw = await fs.readFile(f.abs); }
    catch (e) { if (e && e.code === 'ENOENT') { out.skipped.push(f.rel); continue; } throw e; }
    if (isEncrypted(raw)) {
      out.files[f.rel] = {hash: sha12(raw), bytesIn: null, bytesOut: raw.length, gzip: !!(raw[5] & FLAG_GZIP), already: true};
      continue;
    }
    if (!keys.has(f.id)) keys.set(f.id, deriveKey(masterB64, f.id));
    const enc = encryptBuffer(raw, keys.get(f.id));
    await fs.writeFile(f.abs + '.part', enc);
    await fs.rename(f.abs + '.part', f.abs);
    out.files[f.rel] = {hash: sha12(enc), bytesIn: raw.length, bytesOut: enc.length, gzip: !!(enc[5] & FLAG_GZIP)};
  }
  return out;
}
