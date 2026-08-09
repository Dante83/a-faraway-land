//check-splat-export-encoder — the splat halves must NEVER be written through a 2D canvas.
//
//WHY. A splat texel is four (material id, weight) pairs across two RGBA halves, so ALPHA IS A
//WEIGHT, not opacity. A 2D canvas keeps a PREMULTIPLIED backing store, which makes
//createImageData → putImageData → toBlob a lossy round trip for exactly this data. Measured
//in Firefox:
//
//    in [200,100,50,  0]  ->  out [  0,  0,  0,  0]     RGB destroyed outright
//    in [128, 64,32,  5]  ->  out [153,102, 51,  5]     badly quantised
//    in [ 10, 20,30,128]  ->  out [ 13, 23, 33,128]     still wrong
//    in [  7,  8, 9,255]  ->  out [  7,  8,  9,255]     only alpha 255 survives
//
//director.exportSplat*TilePng did exactly that. Real damage, measured on greenfield: of the
//64 lod-0 splat tiles Bake & Export rewrote, all four halves came back BYTE-IDENTICAL and
//65475 of 65536 texels were flattened to (0,0,0,0). A world painted over days exported with
//no materials at all and the shader drew its flat fallback colour. The coarse lods (1-4) were
//untouched by that bake and stayed correct, which is why the distant hills were textured and
//the ground underfoot was not.
//
//save.js already had the right tool — _encodePngRGBA, a DOM-free writer used by the water,
//navmesh and light tiles for precisely this reason, with a comment naming the premultiply
//trap. The splat halves were simply never migrated onto it. This check is the migration's
//guard, and it is structural because the failure is invisible in any unit that does not have
//a real canvas: the encoder is a browser API and the corruption only happens there.
//
//Run: node tests/test-splat-index/check-splat-export-encoder.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
function assert(cond, msg){
  console.log((cond ? '[ ok ] ' : '[FAIL] ') + msg);
  if(cond) pass++; else fail++;
}
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

const save = strip(fs.readFileSync(path.resolve(ROOT, 'editor/src/save.js'), 'utf8'));
const dir  = strip(fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/director/TerrainDirector.js'), 'utf8'));

//--- 1. the write path goes through the DOM-free encoder ----------------------------------
assert(/function saveSplatHalf\s*\(/.test(save),
  'save.js has saveSplatHalf (the bytes-in, _encodePngRGBA-out writer)');
const body = (save.match(/function saveSplatHalf[\s\S]*?\n  }/) || [''])[0];
assert(/_encodePngRGBA\s*\(/.test(body),
  '...and it encodes with _encodePngRGBA, the same writer water/navmesh/light use');
assert(!/canvas|toBlob|createImageData/i.test(body),
  '...and never touches a canvas');

//--- 2. the baseline writer too --------------------------------------------------------
const base = (save.match(/function _splatBaselinePng[\s\S]*?\n  }/) || [''])[0];
assert(base.length > 0, 'save.js has _splatBaselinePng');
assert(/_encodePngRGBA\s*\(/.test(base) && !/toBlob|createImageData/.test(base),
  '_splatBaselinePng is DOM-free too — a baseline id of 0 in the alpha slot would otherwise ' +
  'take the other three ids to zero with it');

//--- 3. the canvas exporters are GONE, not merely unused --------------------------------
//Leaving them in place is a loaded gun: they look like the obvious thing to call.
for(const fn of ['exportSplatTilePng', 'exportSplat2TilePng',
                 'exportSplatIdxTilePng', 'exportSplatIdx2TilePng', '_exportSplatHalfPng']){
  assert(!new RegExp('prototype\\.' + fn + '\\s*=').test(dir),
    'TerrainDirector no longer defines ' + fn + '() — the canvas encoder is removed, not just ' +
    'bypassed');
}
assert(/prototype\.splatHalfBytes\s*=/.test(dir),
  'TerrainDirector exposes splatHalfBytes() instead — raw RGBA, encoded by the caller');

//--- 4. nothing anywhere still calls the removed encoders --------------------------------
const scanned = [];
(function walk(d){
  for(const e of fs.readdirSync(d, {withFileTypes: true})){
    if(e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(d, e.name);
    if(e.isDirectory()) walk(p);
    else if(e.name.endsWith('.js')) scanned.push(p);
  }
})(path.resolve(ROOT, 'src/js'));
for(const e of fs.readdirSync(path.resolve(ROOT, 'editor/src'))){
  if(e.endsWith('.js')) scanned.push(path.resolve(ROOT, 'editor/src', e));
}
const offenders = scanned.filter(p =>
  /\.exportSplat(2|Idx|Idx2)?TilePng\s*\(/.test(strip(fs.readFileSync(p, 'utf8'))));
assert(offenders.length === 0,
  'no caller anywhere still invokes the removed canvas exporters' +
  (offenders.length ? ' — ' + offenders.map(p => path.relative(ROOT, p)).join(', ') : ''));

//--- 5. the height exporter may keep its canvas, and here is why -------------------------
//It writes 24-bit height across RGB with alpha pinned to 255, and alpha 255 is the one value
//the premultiplied round trip preserves exactly. Stated so nobody "fixes" it later, and so
//the day someone puts data in that alpha the assumption is already written down.
const heightFn = (dir.match(/prototype\.encodeHeightTilePng[\s\S]*?\n};/) || [''])[0];
assert(/dst\[j \+ 3\] = 255/.test(heightFn),
  'the height encoder still pins alpha to 255 — the only reason its canvas path is safe');

console.log('');
console.log(fail ? fail + ' check(s) FAILED' : 'all checks passed');
process.exit(fail ? 1 : 0);
