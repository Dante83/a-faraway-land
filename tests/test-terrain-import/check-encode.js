//check-encode.js — core/heightmap-encode round-trips through core/heightmap-decode: what
//File → Export Heightmap… writes, File → Import Heightmap… must read back onto the same metres.
//Also re-reads each file with ImageMagick where it can (a writer only my decoder accepts would
//prove nothing); that half SKIPS without `convert`.
const path = require('path'), fs = require('fs'), os = require('os');
const { execFileSync } = require('child_process');
global.window = {};
global.ALand = {core: {}, runtime: {}};
eval(fs.readFileSync(path.resolve(__dirname, '../../src/js/vendor/fflate.js'), 'utf8'));
global.fflate = window.fflate;
require(path.resolve(__dirname, '../../src/js/core/heightmap-decode.js'));
require(path.resolve(__dirname, '../../src/js/core/heightmap-encode.js'));
const HD = ALand.core.heightmapDecode, HE = ALand.core.heightmapEncode;

let fails = 0, passes = 0;
function ok(cond, msg){ if(cond){ passes++; console.log('  ✓ ' + msg); } else { fails++; console.log('  ✗ ' + msg); } }

//512² so SL RAW (multiples of 256) and RAW's square-size guess both apply. Metres, 3..420 m.
const W = 512, H = 512, g = new Float32Array(W * H);
for(let y = 0; y < H; y++) for(let x = 0; x < W; x++)
  g[y * W + x] = 210 + 180 * Math.sin(x / 37) * Math.cos(y / 53) + 25 * (x / W) + (x > 400 && y < 60 ? 5 : 0);
let lo = Infinity, hi = -Infinity; for(const v of g){ lo = Math.min(lo, v); hi = Math.max(hi, v); }
const black = Math.floor(lo), white = Math.ceil(hi);

let im = true; try { execFileSync('convert', ['-version'], {stdio: 'ignore'}); } catch(e){ im = false; }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-encode-'));

const CASES = {   //format → tolerance in metres
  'png16': (white - black) / 65535, 'r16': (white - black) / 65535,
  'r32': 1e-4, 'tif32': 1e-4, 'exr32': 1e-4, 'sl-raw': 0.5
};
for(const fmt of Object.keys(HE.FORMATS)){
  const F = HE.FORMATS[fmt];
  const bytes = HE.encode(fmt, g, W, H, { blackM: black, whiteM: white, waterM: 20 });
  const name = 'x.' + F.ext, r = HD.decode(bytes, name);
  let e = 0;
  for(let i = 0; i < g.length; i++){
    const m = r.metres ? r.data[i] : black + r.data[i] * (white - black);
    e = Math.max(e, Math.abs(m - g[i]));
  }
  ok(r.w === W && r.h === H && r.metres === F.metres && e <= CASES[fmt] + 1e-6,
     fmt + ': ' + r.w + '×' + r.h + ' metres=' + r.metres + ', max err ' + e.toExponential(2) + ' m (≤ ' + CASES[fmt].toExponential(2) + ')');
  if(im && (fmt === 'png16' || fmt === 'tif32' || fmt === 'exr32')){
    const f = path.join(dir, name); fs.writeFileSync(f, bytes);
    let out = null;
    try { out = execFileSync('identify', ['-format', '%w %h %z', f], {stdio: 'pipe'}).toString(); } catch(err){ out = 'ERR ' + err.message.split('\n')[0]; }
    ok(/^512 512 (16|32)/.test(out), fmt + ': ImageMagick reads it (' + out.trim() + ')');
  }
}
if(!im) console.log('  (ImageMagick not found — external-reader checks skipped)');
console.log((fails ? 'FAIL' : 'PASS') + ' — ' + passes + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
