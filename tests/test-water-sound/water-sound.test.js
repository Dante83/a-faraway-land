//water-sound.test — the baked water sound environment and the voice ladder that reads it.
//
//What it pins:
//  · only MOVING water is baked (a lake and the sea are silent here), positioned where the
//    noise is (the power-weighted centroid), with honest areas and units
//  · the file round-trips (encode → parse) and refuses what it should
//  · the ladder: a creek beside you is near voices, a river across the valley is a direction,
//    broken water is 'rapids', and the keys are stable as the listener walks
//  · falls: a staircase of drops is ONE sound, the plunge sits at the bottom, the map.json
//    fallback reads the export's own shape
//  · the budget holds, and the hysteresis keeps a voice at the edge from flickering
//
//Run: node tests/test-water-sound/water-sound.test.js

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = { core: {}, runtime: {} };
for(const f of ['src/js/runtime/terrain/WaterEnv.js', 'src/js/core/water-voices.js', 'src/js/core/shore-voices.js']){
  new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand);
}
const WE = ALand.runtime.terrain.WaterEnv;
const WV = ALand.core.WaterVoices;
const SV = ALand.core.ShoreVoices;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function eq(a, b, msg){ ok(a === b, msg + ' (got ' + a + ', wanted ' + b + ')'); }
function approx(a, b, tol, msg){ ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', wanted ' + b + '±' + tol + ')'); }
function section(t){ console.log('\n' + t); }

//A 1024 m world on a 256² solve (4 m cells): a lake on the west, a creek running north–south at
//x≈600 (narrow, fast, small Q), a big slow river along z≈800, and a rapid on the river.
const W = 256, H = 256, X = 1024, Z = 1024, k = X / W;
function world(){
  const n = W * H;
  const f = { level: new Float32Array(n).fill(-1), depth: new Float32Array(n), velX: new Float32Array(n),
              velZ: new Float32Array(n), energy: new Float32Array(n), discharge: new Float32Array(n) };
  for(let j = 0; j < H; j++) for(let i = 0; i < W; i++){
    const x = (i + 0.5) * k, z = (j + 0.5) * k, q = j * W + i;
    if(x < 200){ f.level[q] = 0.01; f.depth[q] = 3; }                                 //lake: still
    if(Math.abs(x - 600) < 3 && z < 700){ f.level[q] = 0.02; f.depth[q] = 0.3; f.velZ[q] = 1.5; f.discharge[q] = 0.4; f.energy[q] = 0.2; }
    if(Math.abs(z - 800) < 12){ f.level[q] = 0.015; f.depth[q] = 2; f.velX[q] = 0.8; f.discharge[q] = 40; f.energy[q] = 0.1; }
    if(Math.abs(z - 800) < 12 && x > 900 && x < 940){ f.velX[q] = 3; f.energy[q] = 0.97; }  //rapids
  }
  return f;
}
const fields = world();
const res = WE.bake(Object.assign({ w: W, h: H, worldX: X, worldZ: Z, vr0: -10, vScale: 1000,
  falls: [{ x: 300, y: 20, z: 300, Q: 10, H: 5, width: 8 }] }, fields));
const F = WE.F;

section('the bake keeps moving water only, where the noise is');
{
  const c = res.cells;
  let lake = 0, area = 0;
  for(let i = 0; i < res.header.count; i++){
    if(c[i * F] < 200 && Math.abs(c[i * F + 1] - 800) > 20) lake++;
    area += c[i * F + 3];
  }
  ok(lake === 0, 'the still lake bakes no cells (' + lake + ')');
  //Creek: 1.5 cells wide × 700 m → ~6 m × 700 m on a 4 m grid (2 columns), river 24 m × 1024 m.
  //Creek: two 4 m columns × 175 rows (z < 700); river: six rows × 256 columns. 16 m² a cell.
  approx(area, 2 * 175 * 16 + 6 * 256 * 16, 1e-3, 'total moving area is the creek + river, m²');
  //Every creek cell's centroid sits ON the creek line, not at its cell centre.
  let worst = 0;
  for(let i = 0; i < res.header.count; i++){
    if(c[i * F + 6] < 1) worst = Math.max(worst, Math.abs(c[i * F] - 600));
  }
  ok(worst < 3, 'creek centroids sit on the creek (worst ' + worst.toFixed(2) + ' m off)');
  //Units: surface height = vr0 + level·vScale.
  const any = Array.from({ length: res.header.count }, (_, i) => i).find(i => c[i * F + 6] < 1);
  approx(c[any * F + 2], -10 + 0.02 * 1000, 1e-3, 'surface height in world metres');
  approx(c[any * F + 4], 1.5, 1e-5, 'speed in m/s');
  ok(res.header.cellM === 8, 'cell size 8 m for a 1 km world (' + res.header.cellM + ')');
}

section('the file round-trips and refuses what it should');
{
  const buf = WE.encode(res), env = WE.parse(buf);
  ok(env && env.n === res.header.count, 'count survives');
  let same = true; for(let i = 0; i < res.cells.length; i++) if(env.cells[i] !== res.cells[i]){ same = false; break; }
  ok(same, 'cells are byte-identical');
  ok(env.falls.length === 1 && env.falls[0].Q === 10, 'falls ride in the header');
  ok(WE.parse(new ArrayBuffer(4)) === null, 'too short → null');
  const bad = buf.slice(0); new Uint8Array(bad)[0] = 88;
  ok(WE.parse(bad) === null, 'wrong magic → null');
  ok(WE.parse(buf.slice(0, buf.byteLength - 8)) === null, 'truncated → null');
  const near = WE.cellsNear(env, 600, 300, 30, []);
  ok(near.length > 0 && near.every(i => Math.hypot(env.cells[i * F] - 600, env.cells[i * F + 1] - 300) <= 30), 'cellsNear is exact');
}

const env = WE.index({ header: res.header, cells: res.cells, falls: res.header.falls, n: res.header.count });

section('the ladder');
{
  const V = WV.create();
  const groups = WV.groupFalls(env.falls, V.options.fallMergeM);
  //Beside the creek, far from the river.
  let out = V.update({ listener: { x: 605, z: 300 }, env, fallGroups: groups });
  const creek = out.filter(s => s.cls === 'creek');
  ok(creek.length >= 2, 'a creek beside you is several voices (' + creek.length + ')');
  ok(creek.some(s => s.tier === 'near'), 'and the nearest are near-tier');
  ok(creek.every(s => s.Q < 1.5 && s.v > 1), 'carrying creek drivers');
  ok(out.length <= V.options.maxVoices + V.options.maxFalls, 'within budget (' + out.length + ')');
  const fall = out.find(s => s.cls === 'fall');
  ok(fall && fall.H === 5 && fall.Q === 10 && fall.v > 9, 'the fall is a voice with its drop and impact speed');

  //Across from the river: it is a direction, and the rapid is 'rapids'.
  out = V.update({ listener: { x: 920, z: 700 }, env, fallGroups: groups });
  ok(out.some(s => s.cls === 'rapids'), 'broken water is rapids');
  const river = out.filter(s => s.cls === 'river');
  ok(river.length >= 1 && river.every(s => s.z > 780 && s.z < 820), 'the river sounds from the river');

  //Keys are stable over small moves.
  const a = V.update({ listener: { x: 605, z: 300 }, env, fallGroups: groups }).map(s => s.key).sort().join();
  const b = V.update({ listener: { x: 605.5, z: 300.5 }, env, fallGroups: groups }).map(s => s.key).sort().join();
  ok(a === b, 'keys do not churn when the listener shuffles half a metre');

  //Nothing near: nothing.
  out = V.update({ listener: { x: 100, z: 100 }, env: null, fallGroups: [] });
  ok(out.length === 0, 'no env, no falls → empty');
}

section('falls: staircases and the map.json fallback');
{
  const stair = [{ x: 0, y: 30, z: 0, Q: 12, H: 5 }, { x: 6, y: 24, z: 4, Q: 12, H: 3 }, { x: 12, y: 20, z: 9, Q: 12, H: 2 },
                 { x: 200, y: 10, z: 0, Q: 3, H: 2 }];
  const g = WV.groupFalls(stair, 20);
  ok(g.length === 2, 'a three-step staircase is one group, the far fall another (' + g.length + ')');
  const big = g.find(x => x.members === 3);
  ok(big && big.H === 10 && big.Q === 12, 'the staircase carries the summed drop');
  ok(big.key === WV.groupFalls(stair, 20).find(x => x.members === 3).key, 'group keys are deterministic');
  const sim = { waterfalls: [{ top: [10, 25, 20], bottom: [11, 20, 20], width: 14, discharge: 12.5, drop: 4.9,
                               site: { pool: { centre: [9, 21.9, 20] } } },
                             { top: [50, 9, 50], bottom: [52, 6, 50], width: 4, discharge: 1, drop: 3 }] };
  const ff = WE.fallsFromSimulation(sim);
  ok(ff.length === 2 && ff[0].x === 9 && ff[0].y === 21.9, 'a carved fall plunges into its pool');
  ok(ff[1].x === 52 && ff[1].H === 3, 'an uncarved one at the bottom of its drop');
  ok(WE.fallsFromSimulation(null).length === 0 && WE.cleanFalls([{ x: NaN, z: 0, Q: 1, H: 1 }]).length === 0, 'junk in, nothing out');
}

section('depth leads: a film trickles, it never roars');
{
  //The classes read DEPTH first. Energy (Froude) alone is not whitewater: a film is "critical"
  //at a walking pace.
  ok(WV.classify(0, 1.3, 1, 0.02) === 'trickle', 'a 2 cm sheet at Fr ≫ 1 is a trickle, not rapids');
  ok(WV.classify(0, 0.8, 0.2, 0.15) === 'creek', '15 cm unbroken is a creek');
  ok(WV.classify(0, 0.5, 0.1, 1.4) === 'river', '1.4 m calm is a river');
  ok(WV.classify(0, 2.5, 1, 0.3) === 'rapids', '30 cm broken is rapids');
  ok(WV.classify(0, 2.5, 1, 0.1) === 'creek', '10 cm broken is still a (lively) creek, not rapids');

  //Ranking power follows the water carried: same area, same speed, ten times the depth.
  ok(WV.power(100, 1, 0.5, 0.3, 10, 4) > 5 * WV.power(100, 1, 0.5, 0.03, 10, 4), 'a 30 cm creek outranks a 3 cm sheet');

  //island-sholes' shape: a wide fast SPILL sheet (Q = 0, off the channel) beside a creek.
  //cells: x, z, y, A, v, e, Q, d
  const cells = [];
  for(let i = 0; i < 40; i++) cells.push(-40 + (i % 8) * 8, 20 + Math.floor(i / 8) * 8, 0, 64, 4.3, 1, 0, 0.04); //sheet, 4 cm
  for(let i = 0; i < 10; i++) cells.push(30, -40 + i * 8, 0, 24, 1.2, 0.3, 0.6, 0.25);                       //creek
  cells.push(0, -60, 0, 64, 0.1, 0.5, 0, 0.01);                                                             //a 1 cm seep
  const n = cells.length / F;
  const e3 = WE.index({ header: { cellM: 8 }, cells: new Float32Array(cells), falls: [], n: n });
  const V = WV.create();
  const out = V.update({ listener: { x: 0, z: 0 }, env: e3, fallGroups: [] });
  const sheet = out.filter(s => s.cls === 'trickle');
  ok(sheet.length >= 1 && !out.some(s => s.cls === 'rapids'), 'the spill sheet is trickle voices, no rapids (' + out.map(s => s.cls) + ')');
  //Friction: 4 cm cannot run at 4.3 m/s. v ≤ K·h^⅔.
  const vMax = V.options.frictionK * Math.pow(0.04, 2 / 3);
  ok(sheet.every(s => s.v <= vMax + 1e-6), 'the sheet is held to what its depth can carry (v ' + sheet.map(s => s.v.toFixed(2)) + ' ≤ ' + vMax.toFixed(2) + ')');
  ok(sheet.every(s => Math.abs(s.d - 0.04) < 1e-6), 'and carries its depth to the recipe');
  ok(out.some(s => s.cls === 'creek'), 'the creek is still heard beside it');
  ok(!out.some(s => s.z < -55 && s.z > -65 && Math.abs(s.x) < 4), 'a 1 cm seep at 0.1 m/s is no voice at all');
}

section('budget and hysteresis');
{
  //A braided delta: lots of separate channels all around the listener.
  const cells = [], n = 64;
  for(let i = 0; i < n; i++){
    const a = i / n * Math.PI * 2, r = 30 + (i % 4) * 50;
    cells.push(Math.sin(a) * r, -Math.cos(a) * r, 0, 200, 1 + (i % 3) * 0.3, 0.2, 3 + i % 5, 1);
  }
  const e2 = WE.index({ header: { cellM: 8 }, cells: new Float32Array(cells), falls: [], n: n });
  const V = WV.create({ maxVoices: 6 });
  const out = V.update({ listener: { x: 0, z: 0 }, env: e2, fallGroups: [] });
  ok(out.length === 6, 'exactly six voices from 64 channels (' + out.length + ')');
  const first = new Set(out.map(s => s.key));
  //A tiny move keeps every voice that was live.
  const again = V.update({ listener: { x: 0.3, z: 0 }, env: e2, fallGroups: [] });
  ok([...first].every(k => again.some(s => s.key === k)), 'nothing live drops out on a 30 cm move');
}


section('the sea\'s edge: a live shore scan (core/shore-voices)');
{
  //A round island: 20 m at the middle, sea level (0) at r = 200 m, centred on (1000, 1000).
  const C = 1000, island = (x, z) => 20 - Math.hypot(x - C, z - C) / 10;
  const S = SV.create();
  //On the east beach, 15 m in from the waterline.
  let out = S.update({ listener: { x: C + 185, z: C }, seaLevel: 0, heightAt: island });
  ok(out.length > 0 && out.length <= S.options.maxVoices, 'beach voices within budget (' + out.length + ')');
  ok(out.every(v => v.cls === 'surf' && v.A > 0 && v.y === 0), 'surf, with metres of shore, on the sea surface');
  const near = out.filter(v => v.tier === 'near');
  ok(near.length >= 1, 'the waterline in front of you is near-tier');
  const front = out.reduce((a, b) => (a.dist < b.dist ? a : b));
  approx(Math.hypot(front.x - C, front.z - C), 200, 2, 'the nearest voice sits ON the shoreline');
  ok(front.nx > 0.9, 'and faces the sea, east (nx ' + front.nx.toFixed(2) + ')');
  ok(front.dist > 10 && front.dist < 25, 'about 15 m away (' + front.dist.toFixed(1) + ')');
  //The far shore (385 m west, over the hill) may be a distant voice — on a small island you
  //hear the sea all round — but never ahead of the beach you stand on: near rings fill first.
  ok(near.every(v => v.x > C + 150), 'every near voice is the east beach');
  const west = out.filter(v => v.x < C);
  ok(west.every(v => v.tier === 'cluster' && v.dist > 300), 'the west beach, if heard at all, is far (' + west.length + ')');
  //Stable keys while you shuffle.
  const keys = out.map(v => v.key).sort().join();
  out = S.update({ listener: { x: C + 186, z: C + 0.7 }, seaLevel: 0, heightAt: island });
  eq(out.map(v => v.key).sort().join(), keys, 'keys stable over a shuffle');
  //In the sea, facing the beach: the voice is the beach in front of you.
  out = S.update({ listener: { x: C + 230, z: C }, seaLevel: 0, heightAt: island });
  ok(out.length > 0 && out.some(v => Math.abs(Math.hypot(v.x - C, v.z - C) - 200) < 3), 'swimming: the beach you face');
  //Unknown ground is never a beach (0 IS sea level in most worlds).
  eq(S.update({ listener: { x: 0, z: 0 }, seaLevel: 0, heightAt: () => NaN }).length, 0, 'NaN heights: no voices');
  out = S.update({ listener: { x: C, z: C }, seaLevel: 0, heightAt: island });
  ok(out.length > 0 && out.every(v => v.tier === 'cluster'), 'mid-island, 200 m from every shore: still heard, from afar');
}
{
  eq(SV.seaLevelOf({ simulation: { seaLevel: 0, bodies: [{ kind: 'lake', level: 16 }, { kind: 'ocean', level: 0.5 }] } }), 0.5, 'sea level is the OCEAN body\'s');
  eq(SV.seaLevelOf({ simulation: { bodies: [{ kind: 'lake', level: 16 }] } }), null, 'no ocean, no surf');
  eq(SV.seaLevelOf(null), null, 'no map, no surf');
}


section('lake shores: lapping where a lake body meets dry ground');
{
  //A 60 m round pond (body 2) at (500, 500) in a hillside; the sea far away. Wetness comes from
  //the water tiles (lakeAt), NaN where a tile is still streaming.
  const pond = (x, z) => Math.hypot(x - 500, z - 500) < 30 ? 2 : -1;
  const ground = (x, z) => 10 + Math.hypot(x - 500, z - 500) / 20;   //rises away from the pond
  const lakes = [{ kind: 'ocean' }, { kind: 'lake', areaM2: 50 }, { kind: 'lake', level: 11, areaM2: 2827 }];
  const S = SV.create();
  let out = S.update({ listener: { x: 540, z: 500 }, heightAt: ground, seaLevel: NaN, lakeAt: pond, lakes });
  const laps = out.filter(v => v.cls === 'lap');
  ok(laps.length > 0 && laps.length <= S.options.maxLakeVoices, 'lap voices within budget (' + laps.length + ')');
  ok(out.every(v => v.cls === 'lap'), 'no surf without a sea');
  const n = laps.reduce((a, b) => (a.dist < b.dist ? a : b));
  approx(Math.hypot(n.x - 500, n.z - 500), 30, 1.5, 'the nearest lap sits on the bank');
  ok(n.nx < -0.9, 'facing into the lake (west)');
  eq(n.y, 11, 'at the lake\'s own level');
  approx(n.fetch, Math.sqrt(2827), 1e-6, 'carrying the lake\'s fetch');
  //A puddle body below minLakeAreaM2 is not a lake.
  out = S.update({ listener: { x: 540, z: 500 }, heightAt: ground, seaLevel: NaN, lakes,
                   lakeAt: (x, z) => Math.hypot(x - 500, z - 500) < 30 ? 1 : -1 });
  eq(out.length, 0, 'a 50 m² puddle laps silently');
  //Streaming: unknown wetness is never an edge.
  out = S.update({ listener: { x: 540, z: 500 }, heightAt: ground, seaLevel: NaN, lakes,
                   lakeAt: (x, z) => x < 520 ? NaN : -1 });
  eq(out.length, 0, 'a tile still loading is not a shoreline');
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
