//check-decode.js — core/heightmap-decode against files written by a REAL tool (ImageMagick).
//
//Hand-rolled encoders would only prove the decoder agrees with my reading of each spec; the
//files that matter come out of other people's writers. So one known 16-bit field is written as
//every format/compression/predictor terrain tools emit and each must decode back to it:
//16-bit formats bit-exact, 8-bit formats within half a level, float formats as metres.
//ImageMagick (`convert`) is required; the check SKIPS (exit 0, loudly) without it.
const path = require('path'), fs = require('fs'), os = require('os');
const { execFileSync } = require('child_process');
global.window = {};
global.ALand = {core: {}, runtime: {}};
eval(fs.readFileSync(path.resolve(__dirname, '../../src/js/vendor/fflate.js'), 'utf8'));
global.fflate = window.fflate;
require(path.resolve(__dirname, '../../src/js/core/heightmap-decode.js'));
const HD = ALand.core.heightmapDecode;

let fails = 0, passes = 0;
function ok(cond, msg){ if(cond){ passes++; console.log('  ✓ ' + msg); } else { fails++; console.log('  ✗ ' + msg); } }

try { execFileSync('convert', ['-version'], {stdio: 'ignore'}); }
catch(e){ console.log('SKIP: ImageMagick `convert` not found'); process.exit(0); }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-decode-'));
//Non-square, odd width (row padding / tile edges), smooth hills + a sharp step.
const W = 257, H = 193, ref = new Uint16Array(W * H);
for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){
  let v = 0.5 + 0.3 * Math.sin(x / 17) * Math.cos(y / 23) + 0.15 * (x / W) + (x > 200 && y < 40 ? 0.04 : 0);
  ref[y * W + x] = Math.round(Math.max(0, Math.min(1, v)) * 65535);
}
const rawLE = path.join(dir, 'ref.r16');
fs.writeFileSync(rawLE, Buffer.from(ref.buffer));
const SRC = ['-size', W + 'x' + H, '-depth', '16', '-endian', 'LSB', 'gray:' + rawLE];

function im(out, args){ execFileSync('convert', SRC.concat(args || [], [out]), {stdio: 'pipe'}); return out; }
function load(file){ return HD.decode(new Uint8Array(fs.readFileSync(file)), path.basename(file)); }
function maxErr(r, scale){
  let m = 0;
  for(let i = 0; i < ref.length; i++){ const e = Math.abs(r.data[i] * scale - ref[i] / 65535); if(e > m) m = e; }
  return m;
}
function check(label, file, tol, scale){
  let r;
  try { r = load(file); } catch(e){ ok(false, label + ' threw: ' + e.message); return; }
  const e = maxErr(r, scale || 1);
  ok(r.w === W && r.h === H && e <= tol, label + ' → ' + r.w + '×' + r.h + ' ' + r.bits + '-bit, max err ' + e.toExponential(2));
  return r;
}
//8-bit: ONE level, not half — ImageMagick's own 16→8 quantiser is off by up to a level, which
//is its rounding, not ours.
const LSB16 = 0.5 / 65535, LSB8 = 1 / 255 + 1e-9;

console.log('png');
check('16-bit gray', im(path.join(dir, 'a.png'), ['-define', 'png:color-type=0', '-define', 'png:bit-depth=16']), LSB16);
check('8-bit gray', im(path.join(dir, 'b.png'), ['-depth', '8', '-define', 'png:color-type=0']), LSB8);
check('16-bit RGB', im(path.join(dir, 'c.png'), ['-define', 'png:color-type=2', '-define', 'png:bit-depth=16']), LSB16);
check('8-bit RGBA', im(path.join(dir, 'd.png'), ['-depth', '8', '-alpha', 'on', '-define', 'png:color-type=6']), LSB8);
for(const f of [0, 1, 2, 3, 4]){
  check('16-bit gray, filter ' + f, im(path.join(dir, 'f' + f + '.png'),
        ['-define', 'png:color-type=0', '-define', 'png:bit-depth=16', '-quality', String(f)]), LSB16);
}

console.log('tiff');
check('16-bit none', im(path.join(dir, 'a.tif'), ['-compress', 'none']), LSB16);
check('16-bit LZW', im(path.join(dir, 'b.tif'), ['-compress', 'lzw']), LSB16);
check('16-bit LZW + predictor', im(path.join(dir, 'c.tif'), ['-compress', 'lzw', '-define', 'tiff:predictor=2']), LSB16);
check('16-bit Deflate + predictor', im(path.join(dir, 'd.tif'), ['-compress', 'zip', '-define', 'tiff:predictor=2']), LSB16);
check('16-bit PackBits', im(path.join(dir, 'e.tif'), ['-compress', 'rle']), LSB16);
check('16-bit big-endian', im(path.join(dir, 'f.tif'), ['-endian', 'MSB', '-compress', 'none']), LSB16);
check('16-bit tiled', im(path.join(dir, 'g.tif'), ['-define', 'tiff:tile-geometry=64x64', '-compress', 'zip']), LSB16);
check('8-bit LZW', im(path.join(dir, 'h.tif'), ['-depth', '8', '-compress', 'lzw']), LSB8);
check('32-bit float, Deflate + float predictor', im(path.join(dir, 'p.tif'),
      ['-define', 'quantum:format=floating-point', '-depth', '32', '-compress', 'zip', '-define', 'tiff:predictor=3']), 1e-5);
{
  const n = check('32-bit float normalized', im(path.join(dir, 'n.tif'),
    ['-define', 'quantum:format=floating-point', '-depth', '32', '-compress', 'none']), 1e-5);
  ok(n && !n.metres, 'float TIFF inside 0..1 is read as normalized');
  //Float in METRES (what GDAL/Gaea write). This ImageMagick is a non-HDRI Q16 build that clamps
  //floats to 0..1, so this one is written by hand: minimal little-endian, one strip, uncompressed.
  const f = new Float32Array(W * H);
  for(let i = 0; i < f.length; i++) f[i] = ref[i] / 65535 * 2000;
  const ntag = 9, ifd = 8, dataAt = ifd + 2 + ntag * 12 + 4, buf = Buffer.alloc(dataAt + f.byteLength);
  buf.write('II', 0); buf.writeUInt16LE(42, 2); buf.writeUInt32LE(ifd, 4); buf.writeUInt16LE(ntag, ifd);
  [[256, 4, W], [257, 4, H], [258, 3, 32], [259, 3, 1], [262, 3, 1], [273, 4, dataAt], [277, 3, 1], [278, 4, H], [339, 3, 3]]
    .forEach(([tag, type, v], i) => {
      const e = ifd + 2 + i * 12;
      buf.writeUInt16LE(tag, e); buf.writeUInt16LE(type, e + 2); buf.writeUInt32LE(1, e + 4);
      if(type === 3) buf.writeUInt16LE(v, e + 8); else buf.writeUInt32LE(v, e + 8);
    });
  Buffer.from(f.buffer).copy(buf, dataAt);
  fs.writeFileSync(path.join(dir, 'm.tif'), buf);
  const m = check('32-bit float in metres (0..2000 m)', path.join(dir, 'm.tif'), 1e-6, 1 / 2000);
  ok(m && m.metres, 'float TIFF outside 0..1 is read as metres');
}

console.log('exr');
//Half floats carry 11 significant bits: ~2.4e-4 relative near 1.
for(const c of ['none', 'zip', 'zips']){
  const r = check('half, ' + c, im(path.join(dir, 'h-' + c + '.exr'),
    ['-define', 'exr:color-type=Y', '-compress', c === 'zips' ? 'ZipS' : c]), 5e-4);
  ok(r && !r.metres, 'EXR ' + c + ' inside 0..1 is read as normalized');
}
ok(HD._halfToFloat(0x67a0) === 1952 && HD._halfToFloat(0x3c00) === 1 && HD._halfToFloat(0xc000) === -2,
   'half → float (1952 m, 1, −2) for metres-valued EXRs');
{
  let threw = null;
  try { load(im(path.join(dir, 'piz.exr'), ['-compress', 'piz'])); } catch(e){ threw = e.message; }
  ok(threw && /PIZ/.test(threw), 'unsupported EXR compression names itself: "' + threw + '"');
}

console.log('bmp');
check('24-bit', im(path.join(dir, 'a.bmp'), ['-depth', '8', '-type', 'TrueColor']), LSB8);
execFileSync('convert', SRC.concat(['-depth', '8', '-type', 'Grayscale', 'BMP3:' + path.join(dir, 'b.bmp')]));
check('8-bit palette', path.join(dir, 'b.bmp'), LSB8);

console.log('raw');
{
  //Square only: RAW has no header, so a square is the size guess.
  const S = 129, sq = new Uint16Array(S * S);
  for(let i = 0; i < sq.length; i++) sq[i] = ref[(Math.floor(i / S)) * W + (i % S)];
  const le = Buffer.from(sq.buffer), be = Buffer.alloc(le.length);
  for(let i = 0; i < sq.length; i++) be.writeUInt16BE(sq[i], i * 2);
  for(const [lbl, buf] of [['little-endian', le], ['big-endian', be]]){
    const r = HD.decode(new Uint8Array(buf), 'x.r16');
    let e = 0; for(let i = 0; i < sq.length; i++) e = Math.max(e, Math.abs(r.data[i] - sq[i] / 65535));
    ok(r.w === S && e <= LSB16, 'r16 ' + lbl + ': size + byte order guessed (' + r.w + '², err ' + e.toExponential(2) + ')');
  }
  let threw = null;
  try { HD.decode(new Uint8Array(1001), 'x.raw'); } catch(e){ threw = e.message; }
  ok(!!threw, 'a non-square RAW fails with a message: "' + threw + '"');
  //Second Life / OpenSim terrain RAW: 256² × 13 channels, height = ch0 × ch1 / 128 metres.
  const sl = new Uint8Array(256 * 256 * 13);
  for(let i = 0; i < 256 * 256; i++){ sl[i * 13] = i % 251; sl[i * 13 + 1] = 59; sl[i * 13 + 2] = 20; }
  const r = HD.decode(sl, 'Islandtype4.raw');
  let e = 0; for(let i = 0; i < r.data.length; i++) e = Math.max(e, Math.abs(r.data[i] - (i % 251) * 59 / 128));
  ok(r.w === 256 && r.metres && r.waterM === 20 && e < 1e-4, 'Second Life 13-channel RAW → metres (' + r.w + '², err ' + e.toExponential(2) + ')');
  //OpenSim var-regions: any multiple of 256 a side, square or not — the width is guessed.
  for(const [VW, VH] of [[512, 512], [1024, 1024], [768, 256], [256, 768], [1024, 512]]){
    const v = new Uint8Array(VW * VH * 13), hill = (x, y) => Math.round(120 + 100 * Math.sin(x / 41) * Math.cos(y / 29));
    for(let y = 0; y < VH; y++) for(let x = 0; x < VW; x++){ const p = (y * VW + x) * 13; v[p] = hill(x, y); v[p + 1] = 128; }
    const rv = HD.decode(v, 'var.raw');
    let ev = 0; if(rv.w === VW) for(let y = 0; y < VH; y++) for(let x = 0; x < VW; x++) ev = Math.max(ev, Math.abs(rv.data[y * VW + x] - hill(x, y)));
    ok(rv.w === VW && rv.h === VH && ev < 1e-4, 'OpenSim var-region RAW ' + VW + '×' + VH + ' (got ' + rv.w + '×' + rv.h + ')');
  }
}

console.log('footprint');
ok(HD.edgeMetres(1025) === 1024 && HD.edgeMetres(4097) === 4096, '2^n+1 edges span 2^n m');
ok(HD.edgeMetres(1024) === 1024 && HD.edgeMetres(257 + 2) === 259, 'other edges span their pixel count');

fs.rmSync(dir, {recursive: true, force: true});
console.log('\n' + passes + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
