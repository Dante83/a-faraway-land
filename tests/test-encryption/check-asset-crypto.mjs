//check-asset-crypto.mjs — "Encrypt object files": the file format, the keys, and the runtime's decrypt.
//
//  · encrypt → decrypt round-trips, through Node (editor/scripts/asset-crypto.mjs) AND through the
//    runtime's own AssetCrypto.js (WebCrypto + DecompressionStream, which Node 22 has)
//  · deterministic: the same file under the same key is the same bytes (visitors keep their cache)
//  · a wrong key, a flipped byte, a changed header flag all refuse to decrypt
//  · compressible files are gzipped first, incompressible ones are not
//  · keyIdFor maps dist paths to the right asset key; encryptFiles never encrypts twice
//  · an unencrypted file passes through the runtime untouched
//
//  node tests/test-encryption/check-asset-crypto.mjs [<a build's dist/ folder, to measure sizes>]
//The optional folder is only READ: every file under its objects/ is encrypted in memory and the
//sizes compared with what a gzip-ing server would send for the plain file.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const AC = await import(path.join(ROOT, 'editor/scripts/asset-crypto.mjs'));

let failed = false;
const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if (!c) failed = true; };
const throws = (f) => { try { f(); return false; } catch (e) { return true; } };

//The runtime file, loaded as a page would: a classic script against `window`.
const sandbox = { console, crypto: globalThis.crypto, atob, Blob, Response, DecompressionStream, Uint8Array, ArrayBuffer, Promise, fetch: null };
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/js/runtime/objects/AssetCrypto.js'), 'utf8'), sandbox);
const RT = sandbox.ALand.runtime.AssetCrypto;
const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

const master = AC.newMasterKey();
const kA = AC.deriveKey(master, 'obj-1'), kB = AC.deriveKey(master, 'obj-2');

//--- keys -------------------------------------------------------------------------------------------
ok(kA.length === 32 && !kA.equals(kB), 'each asset gets its own 32-byte key');
ok(AC.deriveKey(master, 'obj-1').equals(kA), 'and the same one every time (derived, not random)');
ok(!AC.deriveKey(AC.newMasterKey(), 'obj-1').equals(kA), 'another project\'s key gives another asset key');
ok(throws(() => AC.deriveKey('c2hvcnQ=', 'x')), 'a master key that is not 32 bytes is refused');
ok(AC.keyIdFor('objects/obj-1/lod0.glb') === 'obj-1' && AC.keyIdFor('objects/obj-1/lod2-fallback.glb') === 'obj-1' &&
   AC.keyIdFor('objects/obj-1/collider.glb?b=abc') === 'obj-1', 'models, fallbacks and colliders use their asset\'s key');
ok(AC.keyIdFor('objects/textures/bark.png') === 'tex:bark.png' && AC.keyIdFor('objects/textures/bark.png.ktx2') === 'tex:bark.png',
   'a Materials-tab map and its .ktx2 share one key');
ok(AC.keyIdFor('map.json') === null && AC.keyIdFor('tiles/height/0/0.png') === null && AC.keyIdFor('objects/x.glb') === null,
   'nothing outside dist/objects/<asset>/ is an object file');

//--- the format -------------------------------------------------------------------------------------
const meshy = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(200000, 7), crypto.randomBytes(5000)]);
const noisy = crypto.randomBytes(100000);
const eM = AC.encryptBuffer(meshy, kA), eN = AC.encryptBuffer(noisy, kA);
ok(AC.isEncrypted(eM) && eM.subarray(0, 4).toString() === 'ALEN' && eM[4] === 1, 'starts with the ALEN v1 header');
ok(!eM.includes(Buffer.from('glTF')), 'the GLB magic is gone: a saved file does not open as a model');
ok((eM[5] & AC.FLAG_GZIP) && eM.length < meshy.length / 4, 'a compressible file is gzipped before encryption (' + meshy.length + ' → ' + eM.length + ' bytes)');
ok(!(eN[5] & AC.FLAG_GZIP) && eN.length === noisy.length + 8 + 12 + 16, 'an incompressible one is not, and costs exactly 36 bytes');
ok(AC.encryptBuffer(meshy, kA).equals(eM), 'deterministic: the same file encrypts to the same bytes (same ?b= version, cache kept)');
ok(!AC.encryptBuffer(Buffer.concat([meshy, Buffer.from([1])]), kA).subarray(8, 20).equals(eM.subarray(8, 20)), 'a changed file gets a different IV');
ok(AC.decryptBuffer(eM, kA).equals(meshy) && AC.decryptBuffer(eN, kA).equals(noisy), 'Node decrypts both back to the original');
ok(throws(() => AC.decryptBuffer(eM, kB)), 'the wrong key is refused');
const flip = Buffer.from(eM); flip[flip.length - 40] ^= 1;
ok(throws(() => AC.decryptBuffer(flip, kA)), 'a flipped ciphertext byte is refused (GCM tag)');
const hdr = Buffer.from(eM); hdr[5] ^= AC.FLAG_GZIP;
ok(throws(() => AC.decryptBuffer(hdr, kA)), 'a changed header flag is refused (the header is AAD)');

//--- the runtime's decrypt --------------------------------------------------------------------------
const rM = Buffer.from(await RT.decrypt(toAB(eM), kA.toString('base64')));
const rN = Buffer.from(await RT.decrypt(toAB(eN), kA.toString('base64')));
ok(rM.equals(meshy) && rN.equals(noisy), 'the runtime (WebCrypto + DecompressionStream) decrypts what the compile wrote');
const plain = await RT.decrypt(toAB(meshy), null);
ok(Buffer.from(plain).equals(meshy), 'an unencrypted file passes through the runtime untouched');
let rejected = false;
try { await RT.decrypt(toAB(eM), kB.toString('base64')); } catch (e) { rejected = true; }
ok(rejected, 'the runtime rejects the wrong key');
rejected = false;
try { await RT.decrypt(toAB(eM), null); } catch (e) { rejected = /no key/.test(e.message); }
ok(rejected, 'and an encrypted file with no key, saying why');

//--- encryptFiles: in place, never twice ------------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aland-enc-'));
fs.mkdirSync(path.join(tmp, 'objects/obj-1'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'objects/obj-1/lod0.glb'), meshy);
const list = [{ abs: path.join(tmp, 'objects/obj-1/lod0.glb'), rel: 'objects/obj-1/lod0.glb', id: 'obj-1' },
              { abs: path.join(tmp, 'objects/obj-1/lod0-fallback.glb'), rel: 'objects/obj-1/lod0-fallback.glb', id: 'obj-1' }];
const r1 = await AC.encryptFiles(master, list);
const after1 = fs.readFileSync(list[0].abs);
const r2 = await AC.encryptFiles(master, list);
ok(r1.files['objects/obj-1/lod0.glb'] && r1.skipped.length === 1 && r1.skipped[0] === 'objects/obj-1/lod0-fallback.glb',
   'encrypts what exists and skips a sibling that was never made');
ok(fs.readFileSync(list[0].abs).equals(after1) && r2.files['objects/obj-1/lod0.glb'].already &&
   r2.files['objects/obj-1/lod0.glb'].hash === r1.files['objects/obj-1/lod0.glb'].hash, 'a second pass leaves an encrypted file alone (same hash)');
ok(AC.decryptBuffer(after1, kA).equals(meshy), 'and the file on disk decrypts with the asset\'s key');
ok(!fs.existsSync(list[0].abs + '.part'), 'no .part file left behind');
fs.rmSync(tmp, { recursive: true, force: true });

//--- sizes against a real build (optional) -----------------------------------------------------------
const distArg = process.argv[2];
if (distArg) {
  const objDir = path.join(distArg, 'objects');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const files = fs.existsSync(objDir) ? walk(objDir) : [];
  const byExt = {};
  let tRaw = 0, tGz = 0, tEnc = 0, tMs = 0, tDec = 0, n = 0;
  for (const f of files) {
    const rel = path.relative(distArg, f).split(path.sep).join('/');
    const id = AC.keyIdFor(rel);
    if (!id) continue;
    const raw = await fsp.readFile(f);
    if (AC.isEncrypted(raw)) continue;
    const key = AC.deriveKey(master, id);
    const gz = zlib.gzipSync(raw, { level: 6 }).length;       //what a gzip-ing server sends for the plain file
    const t0 = performance.now();
    const enc = AC.encryptBuffer(raw, key);
    const t1 = performance.now();
    const back = Buffer.from(await RT.decrypt(toAB(enc), key.toString('base64')));
    const t2 = performance.now();
    if (!back.equals(raw)) { ok(false, 'round trip of ' + rel); continue; }
    const sent = Math.min(enc.length, raw.length + 64);       //ciphertext does not gzip; servers send it as is
    const ext = (/(-fallback\.glb|\.[a-z0-9]+)$/i.exec(rel) || ['?'])[0].toLowerCase();
    const e = byExt[ext] || (byExt[ext] = { n: 0, raw: 0, gz: 0, enc: 0 });
    e.n++; e.raw += raw.length; e.gz += Math.min(gz, raw.length); e.enc += sent;
    tRaw += raw.length; tGz += Math.min(gz, raw.length); tEnc += sent; tMs += t1 - t0; tDec += t2 - t1; n++;
  }
  const mb = (b) => (b / 1e6).toFixed(2) + ' MB';
  console.log('\nsizes for ' + n + ' object files in ' + objDir + ':');
  console.log('  kind              files      on disk   plain+gzip    encrypted   vs plain+gzip');
  for (const [ext, e] of Object.entries(byExt).sort((a, b) => b[1].raw - a[1].raw)) {
    console.log('  ' + ext.padEnd(16) + String(e.n).padStart(6) + mb(e.raw).padStart(13) + mb(e.gz).padStart(13) + mb(e.enc).padStart(13) +
                ((e.enc / e.gz - 1) * 100).toFixed(1).padStart(10) + ' %');
  }
  console.log('  ' + 'all'.padEnd(16) + String(n).padStart(6) + mb(tRaw).padStart(13) + mb(tGz).padStart(13) + mb(tEnc).padStart(13) +
              ((tEnc / tGz - 1) * 100).toFixed(1).padStart(10) + ' %');
  console.log('  encrypt (compile, gzip -9 + AES): ' + tMs.toFixed(0) + ' ms · decrypt (runtime path, AES + gunzip): ' + tDec.toFixed(0) +
              ' ms = ' + (tRaw / 1e6 / (tDec / 1000)).toFixed(0) + ' MB/s');
  ok(n === 0 || tEnc <= tGz * 1.05, 'encrypted builds download within 5% of a plain build served with gzip');
}

console.log(failed ? '✗ check-asset-crypto: FAILED' : '✓ check-asset-crypto: all passed');
process.exit(failed ? 1 : 0);
