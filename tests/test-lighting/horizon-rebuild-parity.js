//horizon-rebuild-parity — does the CHEAP height source give the same sun shadow as the
//expensive one, on real terrain?
//
//WHAT THIS PROTECTS. A build no longer downloads the horizon atlas; it recomputes it from
//height tiles at load (runtime/terrain/HorizonRuntime.js), and to keep that cheap it reads
//the lod whose texel spacing MATCHES the sweep grid — for greenfield, lod 2: sixteen tiles
//and 2.5 MB, against 256 tiles and 34 MB at lod 0. Those tiles are box-filtered
//downsamples, so they shave ridge crests, and the question the whole design rests on is how
//much of the shadow that costs. Measured on greenfield before the exporter was deleted:
//
//    lod-0 rebuild vs the shipped 55.6 MB horizon.png : 0.003 deg mean, coverage +-0.00pp
//    lod-2 rebuild vs the shipped 55.6 MB horizon.png : 0.284 deg mean, coverage +-0.5pp
//
//So the bound below is not arbitrary — it is that measurement plus a little air. If someone
//changes the assembler, the downsample rule, or the lod pick, this is what notices.
//
//The comparison is DERIVED-vs-NATIVE rather than against the old PNG on purpose: the PNG is
//not shipped any more, and a test that needs a 55.6 MB fixture is a test that gets deleted.
//(If a horizon.png does happen to be sitting in the dist directory, it is checked too.)
//
//NEEDS A COMPILED WORLD next door — ../green-field-test/assets/dist. Skips cleanly without
//one, since that is a sibling checkout and not part of this repo.
//
//Run: node tests/test-lighting/horizon-rebuild-parity.js  [gridSize]   (default 1024)
//
//It costs ~15 s, because the honest reference is a full LOD-0 sweep of a real 4 km
//world and there is no cheaper way to ask this question. Run it at 512 for a quick
//smoke — but read the printed numbers, not the verdict: the error scales with the
//DOWNSAMPLE FACTOR (4x at 1024, 8x at 512), so the bounds below loosen with it.

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const DIST = path.resolve(ROOT, '../green-field-test/assets/dist');

if(!fs.existsSync(path.join(DIST, 'map.json')) || !fs.existsSync(path.join(DIST, 'tiles/height/0'))){
  console.log('horizon-rebuild-parity: SKIPPED (no compiled world at ' + DIST + ')');
  process.exit(0);
}

const ALand = { core: {}, runtime: { streaming: {} } };
['src/js/runtime/streaming/PngDecode.js',
 'src/js/runtime/terrain/BakeInputAssembler.js',
 'src/js/runtime/terrain/HorizonBake.js',
 'src/js/runtime/terrain/HorizonShadow.js',
 'src/js/runtime/terrain/HorizonRuntime.js']
  .forEach(f => new Function('ALand', 'module', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand, {}));

const T = ALand.runtime.terrain;
const HR = T.HorizonRuntime;
const decodePng = ALand.runtime.streaming.decodePngRGBA;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('FAIL: ' + msg); } }

const map = JSON.parse(fs.readFileSync(path.join(DIST, 'map.json'), 'utf8'));
const WORLD = map.bounds.size[0];
const TILE = map.sources.height.tileSize;
const MAXLOD = map.sources.height.maxLod | 0;
const VS = (map.bounds.heightEncoding[1] - map.bounds.heightEncoding[0]) || 1;
//1024 by default because that is what SHIPS (exportHorizonShadow's descriptor), and a
//parity test at a resolution nobody runs is measuring the wrong configuration.
const N = (process.argv[2] | 0) || (process.env.HORIZON_PARITY_N | 0) || 1024;
const INV24 = 1 / 16777215;

//The real runtime decoder, not a stand-in: if a height tile ever stops being 8-bit RGBA
//non-interlaced, the rebuild breaks in the browser and it should break here first.
function tileAt(lod, tx, ty){
  const f = path.join(DIST, 'tiles/height', String(lod), tx + '_' + ty + '.png');
  if(!fs.existsSync(f)) return Promise.resolve(null);
  return decodePng(new Uint8Array(fs.readFileSync(f))).then(png => {
    const n = png.w * png.h, out = new Float32Array(n), d = png.data;
    for(let i = 0; i < n; i++){
      const o = i * 4;
      out[i] = (d[o] * 65536 + d[o + 1] * 256 + d[o + 2]) * INV24;
    }
    return { data: out, width: png.w, height: png.h };
  }, () => null);
}

function sweepFrom(lod){
  const t0 = Date.now();
  return T.BakeInputAssembler.assemble({
    n: N, worldX: WORLD, worldZ: WORLD, tileSize: TILE * Math.pow(2, lod), concurrency: 8,
    getTile: (tx, ty) => tileAt(lod, tx, ty)
  }).then(grid => {
    if(!grid) return null;
    const atlas = T.HorizonShadow.buildAtlas(T.HorizonBake.run({
      grid: grid, w: N, h: N, geom: { spacingWorld: WORLD / N, vScale: VS }, params: { azimuths: 24 }
    }));
    console.log('  lod ' + lod + ' swept in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
    return atlas;
  });
}

//% of the world in shadow at a given sun altitude, sun due south. THE number to compare:
//mean angle error can hide entirely in flat ground, but this is what a screenshot shows.
//⚠ It is also why a comparison at midday proves nothing — this terrain shadows 0.00% above
//25 deg, so every candidate scores identically there.
function coverage(atlas, altDeg){
  const soft = 0.03, az = Math.PI, alt = altDeg * Math.PI / 180;
  let shadowed = 0, total = 0;
  for(let j = 0; j < atlas.h; j += 2){
    for(let i = 0; i < atlas.w; i += 2){
      if(T.HorizonShadow.sampleShadow(atlas, (i + 0.5) / atlas.w, (j + 0.5) / atlas.h, az, alt, soft) < 0.5) shadowed++;
      total++;
    }
  }
  return shadowed / total * 100;
}

function meanAbsDeg(a, b){
  let sum = 0;
  for(let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length * 180 / Math.PI;
}

const derived = HR.pickSourceLod(WORLD, TILE, MAXLOD, N);
console.log('horizon-rebuild-parity: ' + WORLD + ' m world, ' + N + '² grid → lod ' + derived +
            ' (' + (WORLD / N) + ' m per cell)');
ok(derived > 0, 'the derived lod is coarser than native (nothing to test otherwise)');

Promise.all([sweepFrom(derived), sweepFrom(0)]).then(([cheap, native]) => {
  ok(!!cheap && !!native, 'both sweeps produced an atlas');
  if(!cheap || !native) return;

  //The measured bounds are for the 4x downsample the shipping resolution picks. A coarser
  //grid picks a coarser lod and loses proportionally more crest, so scale rather than
  //pretend: at 512 over this world the real numbers are 0.54 deg and 1.4pp, and that is a
  //property of box-filtering, not a regression.
  //Two real data points on this world: 4x costs 0.285° / 0.50pp, 8x costs 0.536° / 1.40pp —
  //each doubling of the filter roughly 2^1.5's the error. That exponent is EMPIRICAL, fitted
  //to those two points and then given ~1.5x of air; it is here so a smoke run at 512 does
  //not read as a failure, not as a claim about fractal terrain in general.
  const slack = Math.max(1, Math.pow(2, 1.5 * (derived - 2)));
  const meanBound = 0.30 * slack, covBound = 0.6 * slack;

  const mean = meanAbsDeg(cheap.data, native.data);
  console.log('  mean |Δangle| = ' + mean.toFixed(3) + '°');
  ok(mean <= meanBound, `the derived lod tracks native within ${meanBound.toFixed(2)}° mean (got ${mean.toFixed(3)}°)`);

  //Coverage across the range where this terrain actually casts anything.
  for(const alt of [60, 25, 15, 8]){
    const c = coverage(cheap, alt), n = coverage(native, alt);
    console.log('  at ' + alt + '°: derived ' + c.toFixed(2) + '%  native ' + n.toFixed(2) + '%');
    ok(Math.abs(c - n) <= covBound,
       `shadow coverage at ${alt}° is within ${covBound.toFixed(1)}pp (${c.toFixed(2)}% vs ${n.toFixed(2)}%)`);
  }

  //Bonus, only when a pre-deletion build is still lying around: the native rebuild should
  //reproduce the atlas the editor's own bake exported, because it runs the same sweep over
  //the same LOD-0 heights.
  const png = path.join(DIST, 'horizon.png');
  const cfg = map.lighting && map.lighting.horizon;
  if(fs.existsSync(png) && cfg && cfg.file && cfg.w === N){
    return decodePng(new Uint8Array(fs.readFileSync(png))).then(img => {
      const shipped = new Float32Array(img.w * img.h);
      for(let i = 0; i < shipped.length; i++){
        const o = i * 4;
        shipped[i] = (((img.data[o] << 8) | img.data[o + 1]) / 65535) * Math.PI - Math.PI / 2;
      }
      if(shipped.length !== native.data.length){
        console.log('  (shipped horizon.png is a different size — not compared)');
        return;
      }
      const m = meanAbsDeg(native.data, shipped);
      console.log('  vs the shipped horizon.png: ' + m.toFixed(3) + '°');
      ok(m <= 0.05, `a native rebuild reproduces the exported atlas (${m.toFixed(3)}°)`);
    });
  }
}).then(() => {
  console.log(`horizon-rebuild-parity: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}, e => {
  console.error('horizon-rebuild-parity: threw', e);
  process.exit(1);
});
