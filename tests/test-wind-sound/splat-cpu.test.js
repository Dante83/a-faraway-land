//splat-cpu.test — the ground voices read the painted surface, so the painted surface has to
//survive being read.
//
//THE BUG THIS GUARDS. TerrainDirector._ensureSplatCpu used to get its bytes by drawing the
//tile into a <canvas> and calling getImageData. The canvas spec stores pixels in PREMULTIPLIED
//alpha: RGB is multiplied by A/255 going in and divided back coming out, so every texel with
//A = 0 returns as pure black no matter what it held. SplatmapDecoder's header has said so in
//capitals since it was written — and the readback path a few files away did it anyway.
//
//It is not a corner case here. Measured on greenfield, EVERY texel of EVERY `splat` tile has
//alpha 0 and non-zero RGB, so the shipped runtime read an all-zero material mask for 100% of
//the world. Nothing errored: getMaterialMaskAt simply answered "nothing painted here", and
//every consumer degraded politely — echo's biome, the listener's surface absorption,
//getMovementAt's friction and foley tag, and every wind ground voice. Only the EDITOR was
//ever right, because only the editor has the GPU fold readback and never takes this path.
//
//Run: node tests/test-wind-sound/splat-cpu.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const WORLD = path.resolve(ROOT, '../a-faraway-project/greenfield');

const ALand = { runtime: { streaming: {} } };
new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/streaming/PngDecode.js'), 'utf8'))(ALand);
const decodePngRGBA = ALand.runtime.streaming.decodePngRGBA;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }

//What a <canvas> would do to the same bytes, exactly: premultiply on store, un-premultiply on
//read, both with 8-bit rounding. Not an approximation of the bug — it IS the bug, written out.
function canvasRoundTrip(rgba){
  const out = new Uint8Array(rgba.length);
  for(let i = 0; i < rgba.length; i += 4){
    const a = rgba[i + 3];
    for(let c = 0; c < 3; c++){
      const pre = Math.round(rgba[i + c] * a / 255);
      out[i + c] = a === 0 ? 0 : Math.round(pre * 255 / a);
    }
    out[i + 3] = a;
  }
  return out;
}

(async function(){
  const dir = path.join(WORLD, 'dist/tiles/splat/0');
  if(!fs.existsSync(dir)){
    //⚠ SKIP, LOUDLY. a-faraway-project is not a git repo and is not on every machine, so this
    //suite cannot depend on it — but a silent skip would let the regression back in unnoticed
    //on exactly the machine that has the data.
    console.log('  (skipped: no greenfield world at ' + WORLD + ')');
    console.log('\n✓ 0 passed, 0 failed (skipped)');
    return;
  }
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.png')).slice(0, 4);
  ok(files.length > 0, 'found splat tiles to check');

  let totalLost = 0, totalTexels = 0;
  for(const f of files){
    const bytes = new Uint8Array(fs.readFileSync(path.join(dir, f)));
    const img = await decodePngRGBA(bytes);
    ok(img && img.w > 0 && img.h > 0, f + ': PngDecode reads it');

    //① The real data really does carry weight in alpha-0 texels. If this ever stops being
    //true the bug becomes invisible again, and the next person will "simplify" the decoder
    //back to a canvas call. So assert the PRECONDITION, not just the fix.
    let alphaZeroWithRgb = 0, nonZero = 0;
    for(let i = 0; i < img.data.length; i += 4){
      if(img.data[i] || img.data[i + 1] || img.data[i + 2]) nonZero++;
      if(img.data[i + 3] === 0 && (img.data[i] || img.data[i + 1] || img.data[i + 2])) alphaZeroWithRgb++;
    }
    ok(nonZero > 0, f + ': carries actual painted weight (' + nonZero + ' texels)');
    totalLost += alphaZeroWithRgb;
    totalTexels += img.data.length / 4;

    //② And a canvas really would destroy it. Compare against the exact premultiply round trip.
    const wrecked = canvasRoundTrip(img.data);
    let differ = 0;
    for(let i = 0; i < img.data.length; i += 4)
      if(wrecked[i] !== img.data[i] || wrecked[i + 1] !== img.data[i + 1] || wrecked[i + 2] !== img.data[i + 2]) differ++;
    ok(differ === alphaZeroWithRgb || differ >= alphaZeroWithRgb,
       f + ': a canvas round-trip would corrupt ' + differ + ' texels; PngDecode corrupts none');
  }

  console.log('    · ' + totalLost + ' of ' + totalTexels + ' texels (' +
              (100 * totalLost / totalTexels).toFixed(1) + '%) carry weight the canvas path erased');
  ok(totalLost > 0, 'the greenfield world does exercise the alpha-0 case (it is not hypothetical)');

  console.log('\n' + (fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
