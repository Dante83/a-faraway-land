//check-physics-adapter — ObjectPhysics: placed objects as real 3D shapes (2026-10-15).
//
//ObjectColliders pushes a 2D circle out of upright boxes and trunks: a rock is a wall or
//nothing, so it cannot be climbed, and an uploaded collision mesh collides as its bounding box.
//ObjectPhysics answers the same resolveBody contract with a capsule against real shapes (Rapier,
//vendored, behind one file). What this pins:
//  1. PARITY where it should hold (trunks, the vertical test) — and on Auto for a solid asset,
//     the real face of the mesh instead of the old shrunk box.
//  2. THE SLOPE LAW — a face flatter than walkSlope carries (no push); a steeper one blocks.
//  3. UPLOADED HULLS — the mesh's own parts collide, not their bounding box.
//  4. THE INSTANCER IS THE AUTHORITY — a re-grounded matrix moves the collider, an unplaced or
//     floating instance is solid at its live pose, and colliders far from anyone are evicted.
//  5. COST — 5 000 trunks, 1 000 queries.
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let fails = 0;
const check = (ok, msg) => { console.log((ok ? '[ ok ] ' : '[FAIL] ') + msg); if(!ok) fails++; };
const near = (a, b, e) => Math.abs(a - b) <= (e ?? 1e-5);

const ALand = { core: {}, runtime: {} };
for(const f of ['src/js/runtime/objects/ObjectColliders.js', 'src/js/runtime/objects/ObjectPhysics.js',
                 'src/js/runtime/terrain/NavmeshQueryCore.js'])
  new Function('ALand', fs.readFileSync(path.join(ROOT, f), 'utf8'))(ALand);
const OC = ALand.runtime.ObjectColliders, OP = ALand.runtime.ObjectPhysics;

const engineFile = path.join(ROOT, 'src/js/vendor/rapier3d-compat.mjs');
const t0 = performance.now();
const ok = await OP.ready(await import(pathToFileURL(engineFile).href));
const initMs = performance.now() - t0;
check(ok && OP.isReady(), `the vendored engine loads and inits (${initMs.toFixed(0)} ms, ${(fs.statSync(engineFile).size / 1048576).toFixed(2)} MB on disk)`);

//--- fixtures (same shapes as check-colliders) -------------------------------------------------
const geo = (points) => ({ attributes: { position: { count: points.length / 3, array: Float32Array.from(points) } } });
function boxPts(x0, x1, y0, y1, z0, z1){
  const p = [];
  for(const x of [x0, x1]) for(const y of [y0, y1]) for(const z of [z0, z1]) p.push(x, y, z);
  return p;
}
function treePts(){
  const p = [];
  for(let k = 0; k < 64; k++){
    const a = k / 64 * Math.PI * 2;
    for(const y of [0, 0.5, 1.0, 2.0, 3.0]) p.push(0.3 * Math.cos(a), y, 0.3 * Math.sin(a));
    for(const y of [3.5, 5, 6]) p.push(3 * Math.cos(a), y, 3 * Math.sin(a));
  }
  return p;
}
function xform(x, y, z, yaw, s){
  const c = Math.cos(yaw || 0), n = Math.sin(yaw || 0); s = s || 1;
  return [c * s, 0, -n * s, 0,  0, s, 0, 0,  n * s, 0, c * s, 0,  x, y, z, 1];
}
//A collider "scene": one mesh node per part, identity world matrices.
function meshScene(parts){
  const nodes = parts.map((pts) => ({ isMesh: true, geometry: geo(pts), matrixWorld: null }));
  return { traverse(cb){ nodes.forEach(cb); } };
}
function world(assets){
  const by = {};
  assets.forEach((a) => {
    const insts = a.at.map((t, i) => ({ id: a.id + '-' + i, assetId: a.id, x: t[0], z: t[2], scale: t[4] || 1 }));
    const xf = new Float32Array(insts.length * 16);
    a.at.forEach((t, i) => xf.set(xform(t[0], t[1], t[2], t[3], t[4]), i * 16));
    by[a.id] = { assetId: a.id, assetRef: { config: a.cfg || {}, _colliderScene: a.hull || null },
                 protos: [{ geometry: geo(a.pts), cl: null }], baseScale: 1, insts, xf,
                 _xfSrc: a.grounded === false ? [] : insts.slice(), _ungrounded: [], _held: a.held || null };
  });
  return { _byAsset: by };
}
const BODY = { radius: 0.3, fromY: 0, height: 1.7, stepUpM: 0.35 };

//--- 1. parity on trunks; the REAL face on Auto ---------------------------------------------------
{
  const W = world([{ id: 'rock', pts: boxPts(-1, 1, 0, 1.5, -1, 1), at: [[10, 0, 10, 0]] }]);
  const b = OP.resolve(W, 11.1, 10, BODY);
  check(OP.describe(W._byAsset.rock).kind === 'hulls', 'Auto on a solid asset collides as the hull of its render mesh');
  check(b.hit && near(b.x, 11.3, 2e-3) && near(b.z, 10, 2e-3), `walking into a rock: stopped at its REAL face, not the old shrunk box (${b.x.toFixed(3)})`);
  check(near(b.nx, 1, 1e-3) && near(b.nz, 0, 1e-3), 'and the contact normal points out of that face');
  check(!OP.resolve(W, 11.31, 10, BODY).hit, 'clear of it: no contact');

  const Y = world([{ id: 'rock', pts: boxPts(-1, 1, 0, 1.5, -1, 1), at: [[0, 0, 0, Math.PI / 4]] }]);
  const ry = OP.resolve(Y, Math.SQRT2 + 0.2, 0, BODY);
  check(ry.hit && near(Math.hypot(ry.x - Math.SQRT2, ry.z), 0.3, 2e-3), 'a yawed rock pushes off its corner by exactly the radius');

  const T = world([{ id: 'oak', cfg: { wind: true }, pts: treePts(), at: [[5, 0, 5, 0]] }]);
  const ta = OC.resolve(T, 5.4, 5, BODY), tb = OP.resolve(T, 5.4, 5, BODY);
  check(tb.hit && near(tb.x, ta.x, 2e-3), `a tree stops you at its trunk, as before (${(tb.x - 5).toFixed(3)} m from the centre)`);
  check(!OP.resolve(T, 6.5, 5, BODY).hit, 'under the canopy, clear of the trunk: no contact');

  const arch = world([{ id: 'beam', pts: boxPts(-1, 1, 2.5, 3, -1, 1), at: [[0, 0, 0, 0]] }]);
  check(!OP.resolve(arch, 0, 0, BODY).hit, 'walk under something whose bottom is above your head');
  const step = world([{ id: 'slab', pts: boxPts(-1, 1, 0, 0.3, -1, 1), at: [[0, 0, 0, 0]] }]);
  check(!OP.resolve(step, 0.5, 0, BODY).hit, 'a top within Step Up is stepped onto, not walked into');
  const wall = world([{ id: 'slab', pts: boxPts(-1, 1, 0, 0.6, -1, 1), at: [[0, 0, 0, 0]] }]);
  check(OP.resolve(wall, 1.2, 0, BODY).hit, '…and one above it is a wall');
  check(OP.resolve(W, 1, 2, { radius: 0.3 }) === null, 'no fromY: it declines, so the director falls back to the 2D push-out');
}

//--- 2. the slope law: gentle faces carry, steep faces block -------------------------------------
//A wedge ramp rising along +X from its toe at x = 0. The walker comes from flat ground (feet 0)
//to where the ramp is exactly Step Up high under them — the last point the ground query would
//lift them from. A walkable face must not shove them back there; a steep one must.
function ramp(deg){
  const t = Math.tan(deg * Math.PI / 180), L = 4;
  return [0, 0, -1,  0, 0, 1,  L, 0, -1,  L, 0, 1,  L, L * t, -1,  L, L * t, 1];
}
const atToe = (deg) => BODY.stepUpM / Math.tan(deg * Math.PI / 180);
{
  for(const [deg, blocks] of [[30, false], [45, false], [60, true], [75, true]]){
    const pts = ramp(deg);
    const W = world([{ id: 'r' + deg, cfg: { collider: 'mesh' }, pts, hull: meshScene([pts]), at: [[0, 0, 0, 0]] }]);
    const touching = OP.overlapCapsule(W, { x: atToe(deg), y: 0.35 + 0.3 + 0.375, z: 0 }, 0.3, 0.375).length > 0;
    const r = OP.resolve(W, atToe(deg), 0, BODY);
    check(touching && !!r && r.hit === blocks, `a ${deg}° face ${blocks ? 'BLOCKS' : 'CARRIES'} (walk slope ${OP.WALK_SLOPE_DEG}°; the capsule is touching it)`);
  }
  const pts = ramp(45);
  const W = world([{ id: 'r', cfg: { collider: 'mesh', walkSlopeDeg: 40 }, pts, hull: meshScene([pts]), at: [[0, 0, 0, 0]] }]);
  check(OP.resolve(W, atToe(45), 0, BODY).hit, 'a per-asset walkSlopeDeg of 40° makes the 45° face a wall');
  //Standing ON a walkable ramp (feet on its surface), nothing pushes at all.
  const W30 = world([{ id: 'r30', cfg: { collider: 'mesh' }, pts: ramp(30), hull: meshScene([ramp(30)]), at: [[0, 0, 0, 0]] }]);
  check(!OP.resolve(W30, 2, 0, { ...BODY, fromY: 2 * Math.tan(Math.PI / 6) }).hit, 'standing on a 30° ramp: no push');
}

//--- 3. uploaded hulls: the parts collide, not their bounding box ---------------------------------
{
  //An L of two 1 m posts, 3 m apart: its bounding box would wall off the gap between them.
  const postA = boxPts(-0.5, 0.5, 0, 2, -0.5, 0.5), postB = boxPts(2.5, 3.5, 0, 2, -0.5, 0.5);
  const all = postA.concat(postB);
  const W = world([{ id: 'gate', cfg: { collider: 'mesh' }, pts: all, hull: meshScene([postA, postB]), at: [[0, 0, 0, 0]] }]);
  check(!OP.resolve(W, 1.5, 0, BODY).hit, 'walk between the two hull parts (the bounding box would block here)');
  check(OC.resolve(W, 1.5, 0, BODY).hit, '(the 2D push-out does block there: it only knows the bounds)');
  const r = OP.resolve(W, 0.7, 0, BODY);
  check(r.hit && near(r.x, 0.8, 2e-3), `and each part blocks on its own face (${r.x.toFixed(3)})`);
  const Z = world([{ id: 'zup', cfg: { collider: 'mesh', upAxis: 'z' }, pts: all,
                     hull: meshScene([boxPts(-0.5, 0.5, -0.5, 0.5, 0, 2)]), at: [[0, 0, 0, 0]] }]);
  check(OP.resolve(Z, 0.7, 0, BODY).hit, 'a Z-up collision mesh is stood up the way the instancer stands the model');
}

//--- 4. the instancer is the authority -------------------------------------------------------------
{
  const W = world([{ id: 'rock', pts: boxPts(-1, 1, 0, 1.5, -1, 1), at: [[0, 0, 0, 0]] }]);
  check(OP.resolve(W, 0.9, 0, BODY).hit, 'a placed rock is there');
  W._byAsset.rock.xf.set(xform(0, 5, 0, 0), 0);   //re-grounded IN PLACE (a terrain edit raised it 5 m)
  check(!OP.resolve(W, 0.9, 0, BODY).hit && OP.resolve(W, 0.9, 0, { ...BODY, fromY: 5 }).hit,
        'a matrix changed in place moves the collider with it');
  W._byAsset.rock.xf.set(xform(0, 0, 0, 0), 0);
  W._byAsset.rock._held = [true];
  check(OP.resolve(W, 0.9, 0, BODY).hit, 'a floating (held) instance is solid too (a boat blocks a swimmer)');
  //It drifts: its placement point is 40 m away from where it is now, so only its LIVE position counts.
  W._byAsset.rock.xf.set(xform(40, 0, 0, 0), 0);
  check(OP.resolve(W, 40.9, 0, BODY).hit && !OP.resolve(W, 0.9, 0, BODY).hit,
        'a floating instance collides where it IS, not where it was placed');
  W._byAsset.rock.xf.set(xform(0, 0, 0, 0), 0);
  W._byAsset.rock._held = null;
  const ghost = world([{ id: 'rock', pts: boxPts(-1, 1, 0, 1.5, -1, 1), at: [[0, 0, 0, 0]], grounded: false }]);
  check(!OP.resolve(ghost, 0.5, 0, BODY).hit, 'an instance the instancer has not placed yet is not there');

  //A 0.6 m slab: approached from the side it is a wall; a body that ended up INSIDE it (a fast
  //step) still goes out sideways, not up — the slab is taller than Step Up.
  const slab = world([{ id: 'slab', pts: boxPts(-1, 1, 0, 0.6, -1, 1), at: [[0, 0, 0, 0]] }]);
  const ri = OP.resolve(slab, 0.5, 0, BODY);
  check(ri.hit && ri.x > 1.29, `sunk inside a slab taller than Step Up: pushed out SIDEWAYS (x ${ri.x.toFixed(3)})`);

  //Tip a 4 × 0.6 m plank 60° about Z, pivoting at its middle: the +X half rears up into a
  //leaning wall, the −X half is buried. (The 2D proxy foreshortens a tilted axis, but it is
  //still a centred upright box: it cannot tell the two halves apart.)
  const tilted = world([{ id: 'plank', pts: boxPts(-2, 2, 0, 0.6, -1, 1), at: [[0, 0, 0, 0]] }]);
  const c = Math.cos(Math.PI / 3), s = Math.sin(Math.PI / 3);
  tilted._byAsset.plank.xf.set([c, s, 0, 0,  -s, c, 0, 0,  0, 0, 1, 0,  0, 0, 0, 1], 0);
  check(OP.resolve(tilted, 0.9, 0, BODY).hit, 'TILT is honoured: the reared-up half is a wall');
  check(!OP.resolve(tilted, -1.5, 0, BODY).hit, '…and the air over the buried half is open');

  const over = OP.overlapCapsule(W, { x: 0.9, y: 1, z: 0 }, 0.3, 0.4);
  check(over.length === 1 && over[0].assetId === 'rock' && near(over[0].nx, 1, 1e-3), 'overlapCapsule names what it touches, normal outward');
  const hit = OP.sweepCapsule(W, { x: 5, y: 1, z: 0 }, { x: -5, y: 1, z: 0 }, 0.3, 0.4);
  check(hit && near(hit.toi, (5 - 1 - 0.3) / 10, 2e-3) && near(hit.nx, 1, 1e-3),
        `sweepCapsule stops at the first face (toi ${hit && hit.toi.toFixed(3)})`);
}

//--- 4b. grass, and footing ----------------------------------------------------------------------------
{
  //A grass tuft 1.5 m tall: blades fanning from the base, no trunk. It sways (wind), so Auto
  //once made it a "trunk" as wide as the clump — 7 000 of them were a hedge maze.
  const tuft = [];
  for(let k = 0; k < 48; k++){
    const a = k / 48 * Math.PI * 2;
    for(const [y, r] of [[0, 0.15], [0.3, 0.3], [0.6, 0.45], [1.0, 0.55], [1.5, 0.6]]) tuft.push(r * Math.cos(a), y, r * Math.sin(a));
  }
  const G = world([{ id: 'grass', cfg: { wind: true }, pts: tuft, at: [[0, 0, 0, 0]] }]);
  check(OC.measure([{ geometry: geo(tuft), cl: null }], { wind: true }, 1).kind === 'none', 'Auto: grass (sways, no distinct trunk) collides as NOTHING');
  check(!OP.resolve(G, 0.2, 0, BODY).hit && !OC.resolve(G, 0.2, 0, BODY).hit, 'so you brush through it (both engines)');
  check(OC.measure([{ geometry: geo(tuft), cl: null }], { wind: true, collider: 'trunk' }, 1).kind === 'trunk', 'asking for Trunk still gets one');
  const T = world([{ id: 'oak', cfg: { wind: true }, pts: treePts(), at: [[5, 0, 5, 0]] }]);
  check(OP.resolve(T, 5.4, 5, BODY).hit, 'a real tree (thin trunk under a wide canopy) still blocks');

  //A gentle rock: a low wide dome, 1.05 m tall, 3 m across, its faces 37–39° all the way up.
  const dome = [];
  for(let k = 0; k < 32; k++){
    const a = k / 32 * Math.PI * 2;
    for(const [y, r] of [[0, 1.5], [0.3, 1.1], [0.7, 0.6], [1.0, 0.2], [1.05, 0]]) dome.push(r * Math.cos(a), y, r * Math.sin(a));
  }
  const D = world([{ id: 'dome', pts: dome, at: [[0, 0, 0, 0]] }]);
  const g1 = OP.groundAt(D, 1.3, 0, 0 + 0.45);
  check(g1 && g1.y > 0.1 && g1.y < 0.45 && g1.assetId === 'dome', `the rock's low shoulder is footing within Step Up (y ${g1 && g1.y.toFixed(3)})`);
  check(!OP.groundAt(D, 0, 0, 0 + 0.45), 'its top is NOT footing from the ground: out of reach');
  const g2 = OP.groundAt(D, 0, 0, 0.7 + 0.45);
  check(g2 && near(g2.y, 1.05, 0.02), `but it is from up on the shoulder (y ${g2 && g2.y.toFixed(3)})`);
  check(!OP.resolve(D, 1.3, 0, { ...BODY, fromY: g1 ? g1.y : 0 }).hit, 'and standing on that shoulder nothing pushes you off it');

  //And getGroundAt takes it, like a surface patch: through NavmeshQueryCore's hook.
  const QC = ALand.runtime.NavmeshQueryCore || (ALand.runtime.terrain && ALand.runtime.terrain.NavmeshQueryCore);
  if(QC && QC.groundAt){
    const ctx = { getHeightAt: () => 0, getNormalAt: () => ({ x: 0, y: 1, z: 0 }), surfaces: [],
                  navAt: () => null, refProfile: { stepUpM: 0.45 },
                  objectGroundAt: (x, z, lim) => OP.groundAt(D, x, z, lim) };
    const gg = QC.groundAt(ctx, 1.3, 0, { fromY: 0 });
    check(gg && near(gg.y, g1.y, 1e-6) && gg.surfaceId === 'object:dome' && gg.zone === 0,
          'getGroundAt stands you on the rock\'s shoulder (WALK, surface object:dome)');
  } else check(false, 'NavmeshQueryCore.groundAt is reachable');
}

//--- 5. cost -----------------------------------------------------------------------------------------
{
  OP._reset();
  const N = 5000, side = Math.ceil(Math.sqrt(N)), at = [];
  for(let i = 0; i < N; i++) at.push([(i % side) * 4, 0, Math.floor(i / side) * 4, 0]);
  const W = world([{ id: 'forest', cfg: { wind: true }, pts: treePts(), at }]);
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const Q = 1000; let hits = 0;
  //A walker: 1 000 steps along a meandering path, the way a controller calls it.
  let x = 10, z = 10, h = 0;
  const tq = performance.now();
  for(let q = 0; q < Q; q++){
    h += (rnd() - 0.5) * 0.6; x += Math.cos(h) * 0.15; z += Math.sin(h) * 0.15;
    const r = OP.resolve(W, x, z, BODY); if(r.hit) hits++; x = r.x; z = r.z;
  }
  const per = (performance.now() - tq) / Q;
  check(per < 0.05, `a walker through 5 000 trees: ${per.toFixed(4)} ms per resolve (budget 0.05), ${hits} contacts`);
  check(OP.liveCount() < 400, `only the trees near the walker hold engine colliders (${OP.liveCount()} of ${N})`);
  //Teleport across the forest a few hundred times: eviction keeps the live set bounded.
  for(let q = 0; q < 400; q++) OP.resolve(W, rnd() * side * 4, rnd() * side * 4, BODY);
  check(OP.liveCount() <= 6000 + 100, `random jumps all over it stay bounded (${OP.liveCount()} live)`);
}

console.log(fails ? `\n${fails} check(s) FAILED` : '\nall checks passed');
process.exit(fails ? 1 : 0);
