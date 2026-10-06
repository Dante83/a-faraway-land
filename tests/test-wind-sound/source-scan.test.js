//source-scan.test — the bridge between the world and the rules.
//
//WindSourceScan is the only piece that touches the instancer's real memory layout, and it is
//the piece with the trap: `entry.sph` is in ORIGIN SPACE, not world space. ObjectInstancer
//keeps instances relative to a group origin so a 4 km world does not lose float precision at
//its far corner, and reading those spheres as world coordinates gives an error that is exactly
//ZERO at the origin and grows with distance — i.e. correct precisely where anyone would test
//it, and wrong everywhere they would actually stand.
//
//Driven against a fake instancer with the real layout rather than against a browser, because
//the layout is the contract and it is checkable.
//
//Run: node tests/test-wind-sound/source-scan.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = { core: {}, runtime: {} };
for(const f of ['src/js/core/acoustics.js', 'src/js/core/wind-field.js',
                'src/js/core/wind-voices.js', 'src/js/core/wind-creak.js',
                'src/js/runtime/objects/ObjectLibrary.js',
                'src/js/runtime/terrain/WindEnv.js',
                'src/js/runtime/objects/WindSourceScan.js']){
  new Function('ALand', 'THREE', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand, {});
}
const WSS = ALand.runtime.WindSourceScan;
const WV = ALand.core.WindVoices;
const OL = ALand.runtime.ObjectLibrary;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function approx(a, b, tol, msg){ ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', wanted ' + b + '±' + tol + ')'); }
function section(t){ console.log('\n' + t); }

//A fake instancer with the REAL layout: sph is [cx,cy,cz,r] per instance in origin space,
//hgt is the per-instance world height, and both are read only up to
//min(insts.length, _xfSrc.length).
function fakeInstancer(assets, groupPos){
  const by = {};
  for(const a of assets){
    const n = a.pos.length;
    const sph = new Float32Array(n * 4), hgt = new Float32Array(n);
    for(let i = 0; i < n; i++){
      sph[i * 4] = a.pos[i][0]; sph[i * 4 + 1] = a.pos[i][1] || 0; sph[i * 4 + 2] = a.pos[i][2];
      sph[i * 4 + 3] = 1;
      hgt[i] = a.heightM;
    }
    by[a.id] = {
      assetId: a.id, assetRef: { id: a.id, config: a.config }, sph, hgt,
      insts: new Array(a.ready == null ? n : a.ready),
      _xfSrc: new Array(a.ready == null ? n : a.ready)
    };
  }
  return { _byAsset: by, _groupPos: groupPos || null };
}

function director(inst, over){
  return Object.assign({
    _objectInstancer: inst,
    mapJson: { materials: [{ name: 'meadow-grass', surfaceType: 'grass' },
                           { name: 'dune', surfaceType: 'sand' }] },
    getHeightAt: (x, z, miss) => 0,
    getMaterialMaskAt: () => null
  }, over || {});
}

section('the origin-space trap');
{
  //The instancer's group sits at (1000, 0, -500). A tree whose SPHERE reads (0,0,0) is really
  //standing at (1000, 0, -500) — a 1118 m error if the offset is forgotten, which is exactly
  //the kind of wrong that a test at the world origin cannot see.
  const inst = fakeInstancer([{ id: 'tree', heightM: 12, config: { wind: true, occlusion: 'foliage' },
                                pos: [[0, 0, 0]] }], { x: 1000, y: 0, z: -500 });
  const scan = WSS.create(director(inst));
  const cands = scan.scanObjects(1000, -500, 200, true);
  ok(cands.length === 1, 'the tree is found when the listener stands where it really is');
  approx(cands[0].x, 1000, 1e-3, 'and reports its WORLD x');
  approx(cands[0].z, -500, 1e-3, 'and its world z');

  //And the negative control: standing at the sphere's raw coordinates must find nothing.
  const scan2 = WSS.create(director(inst));
  ok(scan2.scanObjects(0, 0, 100, true).length === 0,
     'nothing is found at the raw sphere coordinates — the offset is really being applied');
}

section('only what actually sings');
{
  const inst = fakeInstancer([
    { id: 'pine',  heightM: 14, config: { wind: true, occlusion: 'foliage', windVoice: 'needleleaf' }, pos: [[10, 0, 0]] },
    { id: 'oak',   heightM: 11, config: { wind: true, occlusion: 'foliage', windVoice: 'broadleaf' }, pos: [[0, 0, 12]] },
    { id: 'auto',  heightM: 9,  config: { wind: true, occlusion: 'foliage' }, pos: [[-14, 0, 0]] },
    { id: 'rock',  heightM: 3,  config: { wind: false }, pos: [[0, 0, -8]] },
    { id: 'hush',  heightM: 8,  config: { wind: true, windVoice: 'none' }, pos: [[5, 0, 5]] }
  ]);
  const cands = WSS.create(director(inst)).scanObjects(0, 0, 200, true);
  const cls = c => cands.filter(x => x.cls === c).length;
  ok(cls('needleleaf') === 1, 'the authored pine is a needleleaf');
  ok(cls('broadleaf') === 1, 'the authored oak is a broadleaf');
  ok(cls('foliage') === 1, 'the unauthored one gets the middle row, not a guess');
  ok(cands.length === 3, 'and a static rock and an explicitly silenced tree contribute nothing (' +
     cands.length + ' candidates)');
  //windVoiceOf is the single definition — assert it directly too, since both tiers call it.
  ok(OL.windVoiceOf({ wind: false }) === null, 'a static asset has no wind voice');
  ok(OL.windVoiceOf({ wind: true, occlusion: 'foliage' }) === 'foliage', 'a swaying plant defaults to foliage');
  ok(OL.windVoiceOf({ wind: true, occlusion: 'solid', surfaceType: 'wood' }) === 'wood',
     'a swaying SOLID (a sign, a mast) keeps its own surface type');
}

section('the scan is gated on movement, not on frames');
{
  //30,000 instances is not a per-frame cost. The instancer gates its own LOD rebin the same
  //way and for the same reason.
  const inst = fakeInstancer([{ id: 't', heightM: 12, config: { wind: true, occlusion: 'foliage' },
                                pos: [[10, 0, 0]] }]);
  const scan = WSS.create(director(inst));
  const a = scan.scanObjects(0, 0, 20, true);
  ok(a.length === 1, 'the tree is in range to begin with');
  const b = scan.scanObjects(0.5, 0, 20, false);
  ok(a === b, 'half a metre later, the same array is returned untouched — under RESCAN_M (' +
     WSS.RESCAN_M + ' m)');
  //Far enough that the tree at (10,0,0) really leaves the 20 m radius, so a stale answer and a
  //fresh one are distinguishable. The first version moved 50 m with a 200 m radius, where the
  //tree stays in range either way — the assertion could not have failed for the right reason.
  const c = scan.scanObjects(60, 0, 20, false);
  ok(c.length === 0, 'sixty metres later it really does rescan (the tree is now out of range)');
}

section('an asset still streaming in is not read past its transforms');
{
  //`insts` can run ahead of `_xfSrc` while an asset is being built, and the sphere array is
  //zero-filled up there. Reading it would put phantom sources at the group origin — which is
  //a real place, so they would be audible and would not look like an error.
  const inst = fakeInstancer([{ id: 't', heightM: 12, config: { wind: true, occlusion: 'foliage' },
                                pos: [[5, 0, 0], [6, 0, 0], [7, 0, 0], [8, 0, 0]], ready: 2 }]);
  const cands = WSS.create(director(inst)).scanObjects(0, 0, 200, true);
  ok(cands.length === 2, 'only the two instances whose transforms exist (' + cands.length + ')');
}

section('the ground ring gives DIRECTIONS');
{
  //Sand to the west, grass everywhere else. The sector containing west must come back sand.
  const inst = fakeInstancer([]);
  const d = director(inst, {
    getMaterialMaskAt: (x, z) => (x < -2 ? { 'dune': 0.9 } : { 'meadow-grass': 0.8 })
  });
  const scan = WSS.create(d);
  const g = scan.scanGround(0, 0, 999, 8);
  ok(g.length === 8, 'one virtual source per sector (' + g.length + ')');
  const west = g.find(s => s.x < -5);
  ok(west && west.cls === 'sand', 'the western sector is sand, and it is over there');
  ok(g.filter(s => s.cls === 'grass').length >= 4, 'and the rest is grass');
  //A tile that has not streamed must answer NOTHING, not "bare rock". getMaterialMaskAt
  //returns null while a tile is in flight, and null means unknown.
  const none = WSS.create(director(inst)).scanGround(0, 0, 999, 8);
  ok(none.length === 0, 'an unstreamed world contributes no ground voices at all, rather than default ones');
}

section('a boundary sector carries BOTH surfaces, as two voices');
{
  //Half the sector's samples are sand, half grass: both get a voice, neither is a blend.
  const inst = fakeInstancer([]);
  const d = director(inst, {
    getMaterialMaskAt: (x, z) => (Math.hypot(x, z) < 10 ? { 'dune': 0.6, 'meadow-grass': 0.4 } : { 'meadow-grass': 0.9 })
  });
  const g = WSS.create(d).scanGround(0, 0, 999, 8);
  const s0 = g.filter(v => v.sector === 0);
  ok(s0.length === 2 && s0.some(v => v.cls === 'grass') && s0.some(v => v.cls === 'sand'),
     'sector 0 has a grass voice AND a sand voice (' + s0.map(v => v.cls + ' ' + v.weight.toFixed(2)) + ')');
  approx(s0.reduce((a, v) => a + v.weight, 0), 1, 1e-6, 'and their weights are the shares of one sector');
  const pure = WSS.create(director(inst, { getMaterialMaskAt: () => ({ 'meadow-grass': 1, 'dune': 0.05 }) })).scanGround(0, 0, 999, 8);
  ok(pure.length === 8, 'a 5% sprinkle is NOT worth a second voice (' + pure.length + ' voices)');
}

section('ground under water is not a wind surface');
{
  //Sand everywhere; a river covers everything east of x = 2 (60 cm deep), and a 1 cm film of
  //spill sits west of x = -2. Wind cannot reach the river bed; it can still dry the film.
  const inst = fakeInstancer([]);
  const d = director(inst, {
    getMaterialMaskAt: () => ({ 'dune': 1 }),
    getWaterAt: (x, z) => (x > 2 ? { depth: 0.6 } : (x < -2 ? { depth: 0.01 } : null))
  });
  const g = WSS.create(d).scanGround(0, 0, 999, 8);
  ok(!g.some(s => s.x > 5), 'no ground voice out over the river (' + g.filter(s => s.x > 5).length + ')');
  ok(g.some(s => s.x < -5 && s.cls === 'sand'), 'a 1 cm film is still sand in the wind');
  ok(g.length > 0 && g.length < 8, 'the dry sectors keep their voices (' + g.length + ' of 8)');
  const sea = WSS.create(director(inst, { getMaterialMaskAt: () => ({ 'dune': 1 }), getWaterAt: () => ({ depth: 4 }) })).scanGround(0, 0, 999, 8);
  ok(sea.length === 0, 'out at sea: no ground voices at all (' + sea.length + ')');
}

section('the terrain: a gorge howls, a plain does not');
{
  const inst = fakeInstancer([]);
  //A V-valley running north-south: the ground rises 0.8 m per metre east and west of x = 0.
  const vee = director(inst, { getHeightAt: (x, z, miss) => Math.abs(x) * 0.8 });
  const flat = director(inst, { getHeightAt: (x, z, miss) => 0 });
  const plain = WSS.create(flat).scanTerrain(0, 0, 999, 8, 270);
  ok(plain.length === 0, 'flat open ground has no canyon voice (' + plain.length + ')');
  const westerly = WSS.create(vee).scanTerrain(0, 0, 999, 8, 270);   //wind FROM the west, across the valley
  ok(westerly.length > 0 && westerly.every(v => v.cls === 'canyon'), 'the valley floor has canyon voices (' + westerly.length + ')');
  const westW = westerly.filter(v => v.x < 0).reduce((a, v) => a + v.weight, 0);
  const eastW = westerly.filter(v => v.x > 0).reduce((a, v) => a + v.weight, 0);
  ok(westW > eastW * 1.5, 'the wall the wind comes OVER sings loudest (west ' + westW.toFixed(2) + ' vs east ' + eastW.toFixed(2) + ')');
  ok(westerly.every(v => v.y > 5), 'and each voice sits up on its rim, not at your feet');
  //A height miss is unknown, never sea level.
  const unstreamed = WSS.create(director(inst, { getHeightAt: (x, z, miss) => (Math.hypot(x, z) < 1 ? 0 : miss) })).scanTerrain(0, 0, 999, 8, 270);
  ok(unstreamed.length === 0, 'unstreamed tiles around you make no walls');
  //One mound to the north is not an enclosure.
  const mound = director(inst, { getHeightAt: (x, z, miss) => (z < -10 && Math.abs(x) < 20 ? 60 : 0) });
  ok(WSS.create(mound).scanTerrain(0, 0, 999, 8, 0).length === 0, 'a single hill to one side is not a gorge');
  //A crater — walls all round — is.
  const bowl = director(inst, { getHeightAt: (x, z, miss) => Math.hypot(x, z) * 0.7 });
  ok(WSS.create(bowl).scanTerrain(0, 0, 999, 8, 90).length === 8, 'a bowl rings from every side');
}

section('end to end: scan → ladder → creak');
{
  //The whole a-land side in one go, which is what land-terrain._windSources wires up. Nothing
  //here touches audio; it ends at a list of voices with a creak flag.
  const inst = fakeInstancer([
    { id: 'pine', heightM: 15, config: { wind: true, occlusion: 'foliage', windVoice: 'needleleaf' },
      pos: [[8, 0, 0], [60, 0, 40], [70, 0, 45], [80, 0, 50]] },
    { id: 'tuft', heightM: 0.3, config: { wind: true, occlusion: 'none' },
      pos: Array.from({ length: 300 }, (_, i) => [Math.sin(i) * 30, 0, Math.cos(i * 1.7) * 30]) }
  ]);
  const d = director(inst, { getMaterialMaskAt: () => ({ 'meadow-grass': 0.9 }) });
  const scan = WSS.create(d);
  const voices = WV.create({});
  const creak = ALand.core.WindCreak.create();
  const field = ALand.core.WindField.create({ seed: 1337, daySpeedMs: 14, calmSpeedMs: 14 });
  const plants = {};
  let t = 14 * 3600, out = null, creaked = 0;

  for(let f = 0; f < 60 * 60; f++){
    out = voices.update({
      listener: { x: 0, y: 0, z: 0 },
      candidates: scan.scanObjects(0, 0, 140, f === 0),
      ground: scan.scanGround(0, 0, 1 / 60, 8),
      state: field.state(t),
      windAt: (x, z) => field.windAt(x, z, t),
      fluctHzFor: ALand.core.WindField.naturalHzForHeight
    });
    creak.step(out, 1 / 60, (x, z, h) => {
      const k = Math.round(h * 4);
      const p = plants[k] || (plants[k] = field.plantForHeight(h, 4));
      return field.bendAt(x, z, t, p);
    }, field);
    for(const v of out) if(v.creak > 0) creaked++;
    t += 1 / 60;
  }

  const cap = WV.DEFAULTS.maxNear + WV.DEFAULTS.maxCluster + WV.DEFAULTS.maxGround;
  ok(out.length > 0 && out.length <= cap, 'a bounded voice list comes out (' + out.length + ' ≤ ' + cap + ')');
  ok(out.some(v => v.tier === 'near' && v.cls === 'needleleaf'), 'the pine at 8 m is a near voice');
  ok(out.some(v => v.tier === 'cluster'), 'the stand at 70 m is a cluster');
  ok(out.some(v => v.tier === 'ground' && v.cls === 'grass'), 'and the meadow underfoot is a ground voice');
  ok(out.every(v => isFinite(v.gain) && v.gain > 0 && isFinite(v.speedMs) && isFinite(v.fluctHz)),
     'every voice carries finite, usable numbers');
  ok(creaked > 0, 'and the near pine creaked ' + creaked + ' times in a minute of 14 m/s wind');
  console.log('    · ' + out.length + ' voices, ' + creaked + ' creaks in 60 s at 14 m/s');
}

console.log('\n' + (fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
