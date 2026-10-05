//wind-env.test — the baked wind environment must be a faithful stand-in for the live reads.
//
//What it pins:
//  · the file round-trips (encode → parse) and refuses what it should
//  · a baked forest is exactly as LOUD as the trees it stands for — the canopy stores energy
//    Σh², and the voice ladder fed baked cells gives the same cluster energy as fed instances
//  · a baked gorge is the live gorge (one wallsAt, two callers)
//  · an unknown cell falls back to the live read instead of inventing a surface
//
//Run: node tests/test-wind-sound/wind-env.test.js

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = { core: {}, runtime: {} };
for(const f of ['src/js/core/acoustics.js', 'src/js/core/wind-voices.js',
                'src/js/runtime/objects/ObjectLibrary.js',
                'src/js/runtime/terrain/WindEnv.js', 'src/js/runtime/objects/WindSourceScan.js']){
  new Function('ALand', 'THREE', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand, {});
}
const WE = ALand.runtime.terrain.WindEnv;
const WSS = ALand.runtime.WindSourceScan;
const WV = ALand.core.WindVoices;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function approx(a, b, tol, msg){ ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', wanted ' + b + '±' + tol + ')'); }
function section(t){ console.log('\n' + t); }

//A 512 m world: sand west of x = 256, grass east, the top strip unknown (unstreamed); a
//north–south V-valley along x = 256; a stand of 60 pines around (380, 300).
const W = 512;
const surfaceAt = (x, z) => z > 480 ? null : (x < 256 ? { sand: 0.9, soil: 0.1 } : { grass: 1 });
const heightAt = (x, z) => Math.abs(x - 256) * 0.8;
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pines = [];
for(let i = 0; i < 60; i++) pines.push({ cls: 'needleleaf', x: 380 + (rnd() - 0.5) * 40, z: 300 + (rnd() - 0.5) * 40, heightM: 10 + rnd() * 6 });
const baked = WE.bake({ worldX: W, worldZ: W, cellM: 16, surfaceAt, heightAt, candidates: pines });
const env = WE.parse(WE.encode(baked));

section('the file');
{
  ok(env && env.header.nx === 32 && env.header.nz === 32, 'round-trips with its grid (' + (env && env.header.nx) + ')');
  ok(env.cells.length === 32 * 32 * WE.CELL_BYTES, 'and every cell');
  ok(WE.parse(new ArrayBuffer(16)) === null, 'garbage is refused');
  const bad = new Uint8Array(WE.encode(baked)); bad[0] = 0;
  ok(WE.parse(bad.buffer) === null, 'a wrong magic is refused');
  ok(WE.cellFor(4096, 4096) === 16 && WE.cellFor(512, 512) === 8 && WE.cellFor(16384, 8000) === 32,
     'cell size scales with the world, 8..32 m');
}

section('the surface');
{
  const w = WE.surfaceAt(env, 100, 100);
  ok(w && w.sand > 0.85 && w.soil > 0.05, 'west is sand with a little soil (' + JSON.stringify(w) + ')');
  ok(WE.surfaceAt(env, 400, 100).grass > 0.99, 'east is grass');
  ok(WE.surfaceAt(env, 100, 500) === null, 'an unstreamed cell is UNKNOWN, not a guess');
  ok(WE.surfaceAt(env, -5, 100) === null, 'outside the world is unknown');
}

section('the canopy stores ENERGY, so a baked forest is as loud as its trees');
{
  const cells = WE.canopyCells(env, 380, 300, 200, []);
  const eBaked = cells.reduce((s, c) => s + c.hEq * c.hEq, 0);
  const eTrue = pines.reduce((s, p) => s + p.heightM * p.heightM, 0);
  approx(eBaked / eTrue, 1, 0.03, 'Σ baked energy matches Σh² of the trees within the log code');
  ok(cells.every(c => c.cell && c.cls === 'needleleaf'), 'every cell is flagged and classed');
  const mean = pines.reduce((s, p) => s + p.heightM, 0) / pines.length;
  ok(cells.every(c => Math.abs(c.heightM - mean) < 4), 'and carries a plausible mean height');

  //THROUGH THE LADDER: stand 100 m away; cluster energy from cells vs from the instances.
  const L = { x: 380, y: 0, z: 190 };
  const st = { speedMs: 8, turbulenceIntensity: 0.2 };
  const live = WV.create().update({ listener: L, candidates: pines.map((p, i) => Object.assign({ id: i, y: 0 }, p)), state: st });
  const bake = WV.create().update({ listener: L, candidates: [], cells, state: st });
  //Each update normalises by its own loudest voice, so compare the SHAPE: number of
  //clusters, and that both put the stand in the same direction.
  const e = list => list.filter(v => v.tier === 'cluster');
  ok(e(live).length > 0 && e(bake).length > 0, 'both give cluster voices');
  //Gain-weighted mean bearing over all clusters (the loudest single bin can differ by one
  //sector when a cell's centre and its trees straddle a bin edge).
  const bearing = list => { let x = 0, z = 0; for(const v of list){ x += (v.x - L.x) * v.gain; z += (v.z - L.z) * v.gain; } return Math.atan2(x, -z); };
  let db = Math.abs(bearing(e(bake)) - bearing(e(live))); if(db > Math.PI) db = 2 * Math.PI - db;
  ok(db < 0.15, 'pointing the same way (' + db.toFixed(3) + ' rad apart)');
  //…and the absolute energy, before normalisation, via the contribution law:
  const sumE = list => list.reduce((s, c) => { const d = Math.hypot(c.x - L.x, c.z - L.z); const h = c.hEq || c.heightM; return s + (h / d) * (h / d); }, 0);
  approx(sumE(cells) / sumE(pines), 1, 0.15, 'the energy the ladder sees from 110 m is the same');
}

section('a baked gorge is the live gorge');
{
  const live = WE.wallsAt(heightAt, 260, 200, 8);
  const bk = WE.wallsFromEnv(env, 260, 200);
  for(let s = 0; s < 8; s++){
    approx(bk.wall[s], WE.wallsAt(heightAt, 264, 200, 8).wall[s], 0.01, 'sector ' + s + ' wallness');   //cell centre is 264
  }
  ok(bk.wall[2] > 0.9 && bk.wall[6] > 0.9 && bk.wall[0] < 0.1, 'east and west are walls, north is open');
  ok(live.wall[2] > 0.9, 'and the live one agrees');
}

section('the scanner uses the bake, and falls back live where it must');
{
  let liveReads = 0;
  const director = {
    getHeightAt: (x, z, miss) => heightAt(x, z),
    getMaterialMaskAt: (x, z) => { liveReads++; return { 'meadow-grass': 1 }; },
    mapJson: { materials: [{ name: 'meadow-grass', surfaceType: 'grass' }] }
  };
  const scan = WSS.create(director, env);
  const g = scan.scanGround(100, 100, 999, 8);
  ok(g.length >= 8 && g.every(v => v.cls === 'sand' || v.cls === 'soil'), 'ground in the sand comes from the bake (' + g.map(v => v.cls).join(',') + ')');
  ok(liveReads === 0, 'with no live splat read at all');
  WSS.create(director, env).scanGround(100, 495, 999, 8);
  ok(liveReads > 0, 'but an unknown cell is read live (' + liveReads + ' reads)');
  const walls = WSS.create(director, env).scanTerrain(256, 200, 999, 8, 270);
  ok(walls.length > 0 && walls.every(v => v.cls === 'canyon'), 'the valley floor gets canyon voices from the bake');
  ok(scan.scanCells(380, 300, 140).length > 0, 'and canopy cells come back for the ladder');
  ok(WSS.create(director).scanCells(380, 300, 140).length === 0, 'none without a bake');
}

console.log('\n' + (fail ? '✗ ' : '✓ ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
