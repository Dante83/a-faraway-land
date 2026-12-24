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
                 protos: a.protos || [{ geometry: geo(a.pts), cl: null }], baseScale: 1, insts, xf,
                 _xfSrc: a.grounded === false ? [] : insts.slice(), _ungrounded: [], _held: a.held || null };
  });
  return { _byAsset: by };
}
const BODY = { radius: 0.3, fromY: 0, height: 1.7, stepUpM: 0.35 };

//--- 0. warm: the shapes are described ahead of the first query, one asset type within a budget -----------------
{
  const W = world([{ id: 'rockA', pts: boxPts(-1, 1, 0, 1.5, -1, 1), at: [[10, 0, 10, 0]] },
                   { id: 'rockB', pts: boxPts(-1, 1, 0, 1.5, -1, 1), at: [[30, 0, 30, 0]] }]);
  check(OP.warm(W, 1e-9) === false && !!W._byAsset.rockA._phys !== !!W._byAsset.rockB._phys, 'warm with no time left: one asset type described, the other left for the next frame');
  check(OP.warm(W, 1000) === true && W._byAsset.rockA._phys && W._byAsset.rockB._phys, 'and the next: the rest, and it says it is done');
  const P = W._byAsset.rockA._phys;
  check(OP.warm(W, 1000) === true && W._byAsset.rockA._phys === P, 'done is done: nothing described again');
  check(OP.resolve(W, 11.1, 10, BODY).hit, 'and a warmed asset collides as before');
}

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
  //what a visitor points a torch at: the first collision shape along a ray, however far it starts
  const ray = OP.raycast(W, { x: 30, y: 1, z: 0 }, { x: -1, y: 0, z: 0 }, 50);
  check(ray && near(ray.distance, 29, 2e-3) && near(ray.normal.x, 1, 1e-3) && ray.assetId === 'rock',
        `raycast meets the first face (at ${ray && ray.distance.toFixed(3)} m, several steps along)`);
  check(!OP.raycast(W, { x: 30, y: 1, z: 0 }, { x: -1, y: 0, z: 0 }, 20), 'raycast: no further than asked');
  check(!OP.raycast(W, { x: 30, y: 1, z: 0 }, { x: 0, y: 1, z: 0 }, 50) && !OP.raycast(W, { x: 30, y: 1, z: 5 }, { x: -1, y: 0, z: 0 }, 50),
        'raycast: the sky, and a ray that passes beside it, meet nothing');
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

//--- 4c. see-through faces are air; each part hulls on its own (2026-11-08) --------------------------
//Nothing in a world has ever set config.wind, so grass and trees were all Auto-SOLID: hulled
//whole. A clump of grass cards was a dome you walked into and SAT ON (the avatar's seat found
//its top as ground), and a tree whose leaves were not flagged foliage a cone round its canopy.
{
  const cutout = { alphaTest: 0.5, userData: {} }, blend = { transparent: true, map: {}, userData: {} };
  const opaque = { userData: {} }, glass = { transparent: true, opacity: 0.3, userData: {} };
  //A clump of crossed grass cards, 0.8 m tall, 0.9 m across, NOT flagged as swaying.
  const cards = [];
  for(let k = 0; k < 6; k++){
    const a = k / 6 * Math.PI, c = 0.45 * Math.cos(a), n = 0.45 * Math.sin(a);
    cards.push(-c, 0, -n,  c, 0, n,  c, 0.8, n,  -c, 0.8, -n);
  }
  const card = (m) => [{ geometry: geo(cards), material: m, cl: null }];
  check(OP.describe({ assetRef: { config: {} }, protos: card(cutout), baseScale: 1 }) === null, 'alpha-cut grass cards: no collider at all');
  check(OP.describe({ assetRef: { config: {} }, protos: card(blend), baseScale: 1 }) === null, 'alpha-blended cards: none either');
  check(OC.measure(card(cutout), {}, 1).kind === 'none', '…and the 2D push-out agrees (see-through)');
  const G = world([{ id: 'tuft', pts: cards, protos: card(cutout), at: [[0, 0, 0, 0]] }]);
  check(!OP.resolve(G, 0.2, 0, BODY).hit && !OC.resolve(G, 0.2, 0, BODY).hit, 'you walk through the grass (both engines)');
  check(!OP.groundAt(G, 0, 0, 0.5 + 0.45), 'and its top is not footing: nothing to sit on above the real ground');
  const glassPane = OP.describe({ assetRef: { config: {} }, protos: card(glass), baseScale: 1 });
  check(glassPane && glassPane.kind === 'hulls', 'untextured transparency (glass) is still solid');
  check(OP.describe({ assetRef: { config: { collides: 'solid' } }, protos: card(cutout), baseScale: 1 }) !== null, 'the Solid rule collides even with see-through cards');

  //A tree drawn as ONE mesh: an opaque trunk (group 0) and a cutout canopy (group 1).
  const trunk = [], crown = [];
  for(let k = 0; k < 16; k++){
    const a = k / 16 * Math.PI * 2;
    for(const y of [0, 2.5]) trunk.push(0.2 * Math.cos(a), y, 0.2 * Math.sin(a));
    for(const [y, r] of [[2.5, 2.5], [4, 3], [5.5, 1]]) crown.push(r * Math.cos(a), y, r * Math.sin(a));
  }
  const all = trunk.concat(crown), nT = trunk.length / 3, nAll = all.length / 3;
  const idx = []; for(let i = 0; i < nAll; i++) idx.push(i);
  const treeGeo = { attributes: { position: { count: nAll, array: Float32Array.from(all) } },
                    index: { count: nAll, array: Uint32Array.from(idx) },
                    groups: [{ start: 0, count: nT, materialIndex: 0 }, { start: nT, count: nAll - nT, materialIndex: 1 }] };
  const tree = [{ geometry: treeGeo, material: [opaque, cutout], cl: null }];
  const TR = world([{ id: 'tree', pts: all, protos: tree, at: [[0, 0, 0, 0]] }]);
  check(!OP.resolve(TR, 1.2, 0, BODY).hit, 'under its canopy, 1.2 m from the trunk: no invisible cone');
  check(OP.resolve(TR, 0.4, 0, BODY).hit, 'its trunk still stops you');

  //A bench-like asset of two separate leg blocks 1.6 m apart (two mesh parts) under nothing.
  const legA = boxPts(-1.1, -0.5, 0, 1.0, -0.3, 0.3), legB = boxPts(0.5, 1.1, 0, 1.0, -0.3, 0.3);
  const two = [{ geometry: geo(legA), material: opaque, cl: null }, { geometry: geo(legB), material: opaque, cl: null }];
  const B = world([{ id: 'pair', pts: legA.concat(legB), protos: two, at: [[0, 0, 0, 0]] }]);
  check(OP.describe(B._byAsset.pair).parts.length === 2, 'Auto hulls each mesh part on its own');
  check(!OP.resolve(B, 0, 0, BODY).hit, 'walk between the parts: the gap is not filled in');
  check(OP.resolve(B, 0.6, 0.5, BODY).hit, 'each part still blocks');
}

//--- 4d. the SHELL: concave one-mesh assets collide as their surface, not as one hull (2026-11-09) -----
//One convex hull per mesh part filled every concavity with air that collided: a low-poly tree's opaque crown made a
//cone you met a metre from its trunk, a hut's doorway and inside were solid, an arch's opening was a wall.
{
  const opaque = { userData: {} };
  //boxes merged into ONE indexed triangle mesh (12 triangles each)
  const meshOf = (boxes) => {
    const pos = [], idx = [];
    for(const [x0, x1, y0, y1, z0, z1] of boxes){
      const b = pos.length / 3;
      for(const x of [x0, x1]) for(const y of [y0, y1]) for(const z of [z0, z1]) pos.push(x, y, z);
      //corners: 0 000, 1 001, 2 010, 3 011, 4 100, 5 101, 6 110, 7 111 (x, y, z bits)
      for(const f of [[0,1,3,2],[4,6,7,5],[0,4,5,1],[2,3,7,6],[0,2,6,4],[1,5,7,3]]) idx.push(b+f[0], b+f[1], b+f[2], b+f[0], b+f[2], b+f[3]);
    }
    return { attributes: { position: { count: pos.length / 3, array: Float32Array.from(pos) } }, index: { count: idx.length, array: Uint32Array.from(idx) } };
  };
  const asset = (id, boxes, at) => ({ id, pts: [], protos: [{ geometry: meshOf(boxes), material: opaque, cl: null }], at: [at || [0, 0, 0, 0]] });

  //an arch: two pillars 0.8 x 2.5 m and a lintel above head height, one mesh
  const A = world([asset('arch', [[-2, -1.2, 0, 2.5, -0.3, 0.3], [1.2, 2, 0, 2.5, -0.3, 0.3], [-2, 2, 2.5, 3.2, -0.3, 0.3]])]);
  check(OP.describe(A._byAsset.arch).source === 'shell', 'a one-mesh arch collides as its shell');
  check(!OP.resolve(A, 0, 0, BODY).hit, 'walk through its opening (one hull walled it off)');
  check(OP.resolve(A, -1.6, 0.5, BODY).hit, 'its pillar still blocks');

  //a low-poly tree: a 0.4 m trunk to 3 m and an opaque 4 m crown from 3 to 5 m, one mesh
  const T = world([asset('tree', [[-0.2, 0.2, 0, 3, -0.2, 0.2], [-2, 2, 3, 5, -2, 2]])]);
  check(!OP.resolve(T, 1.0, 0, BODY).hit, 'a metre from its trunk, under the crown: no invisible cone');
  check(OP.resolve(T, 0.35, 0, BODY).hit, 'the trunk stops you');

  //a hut 4 x 4 m, walls 0.3 m thick and 2.4 m high, a 1.2 m doorway in the front (+z) wall, a roof slab on top
  const H = world([asset('hut', [[-2, 2, 0, 2.4, -2, -1.7], [-2, -1.7, 0, 2.4, -2, 2], [1.7, 2, 0, 2.4, -2, 2],
    [-2, -0.6, 0, 2.4, 1.7, 2], [0.6, 2, 0, 2.4, 1.7, 2], [-2, 2, 2.4, 2.7, -2, 2]])]);
  check(!OP.resolve(H, 0, 1.85, BODY).hit, 'walk in through its doorway');
  check(!OP.resolve(H, 0, 0, BODY).hit, 'and stand inside it (it is air)');
  check(OP.resolve(H, 1.2, 1.85, BODY).hit, 'a body overlapping its front wall beside the door is pushed out');
  check(OP.resolve(H, 0, -2.2, BODY).hit && OP.resolve(H, 0, -1.5, BODY).hit, 'its back wall blocks from outside and from inside');

  //a boulder 3 x 1.5 x 3 m: stopped at its real face, and its top is footing everywhere - no seams between pieces
  const R = world([asset('rock', [[-1.5, 1.5, 0, 1.5, -1.5, 1.5]], [10, 0, 10, 0])]);
  const rb = OP.resolve(R, 11.65, 10, BODY);
  check(rb.hit && near(rb.x, 11.8, 0.03), `walking into a boulder: stopped at its face (${rb.x.toFixed(3)})`);
  let seams = 0;
  for(let x = -1.3; x <= 1.3; x += 0.1) for(let z = -1.3; z <= 1.3; z += 0.37){ const g = OP.groundAt(R, 10 + x, 10 + z, 1.5 + 0.45); if(!g || Math.abs(g.y - 1.5) > 0.03) seams++; }
  check(seams === 0, 'its top is footing at every point probed (' + seams + ' misses)');
}

//--- 4d2. THE EXACT MESH where the shell cannot carve (David, 2026-11-27: an invisible wall in a canyon) ----
//Too big to shell, the asset fell back to one hull of the whole model (a canyon became a block across its own
//passage); a shelled asset placed at a large scale stretched every piece across its openings.
{
  const opaque = { userData: {} };
  const meshOf = (boxes) => {
    const pos = [], idx = [];
    for(const [x0, x1, y0, y1, z0, z1] of boxes){
      const b = pos.length / 3;
      for(const x of [x0, x1]) for(const y of [y0, y1]) for(const z of [z0, z1]) pos.push(x, y, z);
      for(const f of [[0,1,3,2],[4,6,7,5],[0,4,5,1],[2,3,7,6],[0,2,6,4],[1,5,7,3]]) idx.push(b+f[0], b+f[1], b+f[2], b+f[0], b+f[2], b+f[3]);
    }
    return { attributes: { position: { count: pos.length / 3, array: Float32Array.from(pos) } }, index: { count: idx.length, array: Uint32Array.from(idx) } };
  };
  const asset = (id, boxes, at) => ({ id, pts: [], protos: [{ geometry: meshOf(boxes), material: opaque, cl: null }], at: [at || [0, 0, 0, 0]] });

  //a canyon: two walls 160 m long, 2 m thick, 25 m high, a 6 m passage between them, one mesh
  const C = world([asset('canyon', [[-5, -3, 0, 25, -80, 80], [3, 5, 0, 25, -80, 80]])]);
  const dc = OP.describe(C._byAsset.canyon);
  check(dc && dc.kind === 'mesh', 'a canyon too big to shell finely collides as its exact mesh (' + (dc && dc.source) + ')');
  check(!OP.resolve(C, 0, 0, BODY).hit && !OP.resolve(C, 0, 60, BODY).hit, 'walk down its passage: no invisible wall');
  const cw = OP.resolve(C, 2.85, 0, BODY);
  check(cw.hit && near(cw.x, 2.7, 0.03), `its wall stops you at the face (${cw.x.toFixed(3)})`);
  check(OP.resolve(C, -2.85, 10, BODY).hit, 'and the other wall');

  //an arch shelled at its own size, placed at 8x: the opening stays open (the mesh takes over)
  const A8 = world([asset('arch8', [[-2, -1.2, 0, 2.5, -0.3, 0.3], [1.2, 2, 0, 2.5, -0.3, 0.3], [-2, 2, 2.5, 3.2, -0.3, 0.3]], [0, 0, 0, 0, 8])]);
  check(OP.describe(A8._byAsset.arch8).source === 'shell', 'the arch is a shell at its own size');
  check(!OP.resolve(A8, 0, 0, BODY).hit && !OP.resolve(A8, 7, 0, BODY).hit, 'at 8x, walk through its 19 m opening');
  //(at its face: the mesh is hollow, like the shell, and a body walking in meets the face first)
  const p8 = OP.resolve(A8, -9.45, 0, BODY);
  check(p8.hit && near(p8.x, -9.3, 0.03), `its 8x pillar stops you at the face (${p8.x.toFixed(3)})`);
  //THE HOLLOW MESH IS NOT FOOTING FROM INSIDE (David, 2026-11-27: a bridge's lip a little over Step Up, then knee-deep
  //in the deck): a 160 m deck slab 0.3 m thick whose top is 0.6 m up (over a 0.45 Step Up) is too big to shell
  const rails = (y0) => [[-80, 80, y0, 1.6, 1.9, 2], [-80, 80, y0, 1.6, -2, -1.9]];   //side rails, clear of the probe
  const D = world([asset('deck', [[-80, 80, 0.3, 0.6, -2, 2]].concat(rails(0.3)))]);
  check(OP.describe(D._byAsset.deck).kind === 'mesh', 'a 160 m deck collides as its exact mesh');
  const gIn = OP.groundAt(D, 0, 0, 0 + 0.45);
  check(!gIn, 'from the ground (feet 0, Step Up 0.45 inside the slab): no footing on its underside (' + JSON.stringify(gIn && gIn.y) + ')');
  check(!OP.groundAt(D, 0, 0, 0 + 0.45, { supportM: 0.15 }), '...nor for a body asking for broad footing');
  const gTop = OP.groundAt(D, 0, 0, 0.6 + 0.45);
  check(gTop && near(gTop.y, 0.6, 1e-3), 'standing on it: its top carries (' + (gTop && gTop.y.toFixed(3)) + ')');
  const gLow = OP.groundAt(world([asset('deck2', [[-80, 80, 0.1, 0.4, -2, 2]].concat(rails(0.1)))]), 0, 0, 0.45);
  check(gLow && near(gLow.y, 0.4, 1e-3), 'a lip within Step Up: stepped onto, on its top (' + (gLow && gLow.y.toFixed(3)) + ')');
  const A1 = world([asset('arch1', [[-2, -1.2, 0, 2.5, -0.3, 0.3], [1.2, 2, 0, 2.5, -0.3, 0.3], [-2, 2, 2.5, 3.2, -0.3, 0.3]])]);
  check(!OP.resolve(A1, 0, 0, BODY).hit && OP.resolve(A1, -1.6, 0.5, BODY).hit, 'and at 1x it is unchanged');
}

//--- 4e. route kits: bent pieces are solid, as drawn (2026-11-09) ---------------------------------------
//A kit piece (a railway's ballast and sleepers) is bent along its route, not placed: the engine never saw it and a
//visitor walked through the ballast. RouteMeshBuilder now hands each route's bent pieces over as a world-space
//triangle mesh; footing on it and walls of it work like any object's - whichever way its triangles wind.
{
  const tris = (boxes, flip) => {
    const pos = [], idx = [];
    for(const [x0, x1, y0, y1, z0, z1] of boxes){
      const b = pos.length / 3;
      for(const x of [x0, x1]) for(const y of [y0, y1]) for(const z of [z0, z1]) pos.push(x, y, z);
      for(const f of [[0,1,3,2],[4,6,7,5],[0,4,5,1],[2,3,7,6],[0,2,6,4],[1,5,7,3]]){
        const t = [b+f[0], b+f[1], b+f[2], b+f[0], b+f[2], b+f[3]];
        if(flip){ [t[1], t[2]] = [t[2], t[1]]; [t[4], t[5]] = [t[5], t[4]]; }
        idx.push(...t);
      }
    }
    return { positions: Float32Array.from(pos), indices: Uint32Array.from(idx) };
  };
  for(const flip of [false, true]){
    //a ballast bed 0.4 m high, 2.4 m wide, 20 m long along x at z = 50, and a 1 m wall beside it
    const deck = tris([[40, 60, 0, 0.4, 48.8, 51.2], [40, 60, 0, 1.0, 53, 53.3]], flip);
    OP.setRouteMeshes([{ pathId: 'rail', positions: deck.positions, indices: deck.indices, tag: 'gravel' }]);
    const g = OP.groundAt(null, 50, 50, 0.45 + 0.4);
    check(g && near(g.y, 0.4, 0.01) && g.assetId === 'route:rail' && g.tag === 'gravel',
      `${flip ? 'reversed' : 'outward'} winding: a visitor stands ON the ballast (y ${g && g.y.toFixed(3)}), not in it`);
    check(OP.groundAt(null, 50, 50, 0.45 + 0.4 + 0.5) !== null, '...from above it too');
    const w = OP.resolve(null, 50, 52.85, BODY);
    check(w && w.hit && w.z < 52.75, `...and its 1 m wall pushes a body out (${w && w.z.toFixed(3)})`);
    check(!OP.resolve(null, 50, 50, { ...BODY, fromY: 0.4 }).hit, '...while standing on the ballast pushes nothing');
  }
  //A BODY IS NOT CARRIED BY A RAIL HEAD (2026-11-09: walking the track, a visitor popped up onto the rails).
  //0.4 m of ballast, sleepers 5 cm proud of it, two rails 7 cm wide on top at 0.6
  const B = { supportM: 0.15 }, up = 0.45 + 0.45;
  for(const flip of [false, true]){
    const boxes = [[40, 60, 0, 0.4, 48.8, 51.2], [40, 60, 0.38, 0.6, 49.215, 49.285], [40, 60, 0.38, 0.6, 50.715, 50.785]];
    for(let x = 40; x < 60; x += 0.6) boxes.push([x, x + 0.25, 0.3, 0.45, 49, 51]);
    const t = tris(boxes, flip);
    OP.setRouteMeshes([{ pathId: 'track', positions: t.positions, indices: t.indices, tag: 'gravel' }]);
    const foot = OP.groundAt(null, 50, 49.25, up);
    check(foot && near(foot.y, 0.6, 0.01), `a foot still stands on the rail (y ${foot && foot.y.toFixed(3)})`);
    for(const sup of [0.15, 0.05]){                       //a grown body, and a small child
      let top = -1, low = 9, none = 0;
      for(let x = 48; x < 52; x += 0.037) for(let z = 49; z <= 51; z += 0.0171){
        const g = OP.groundAt(null, x, z, up, { supportM: sup });
        if(!g){ none++; continue; }
        top = Math.max(top, g.y); low = Math.min(low, g.y);
      }
      check(!none && top < 0.47 && low > 0.36, `a body (support ${sup}) crossing and following the track stays on ballast and sleepers (${low.toFixed(3)}..${top.toFixed(3)}, ${none} holes)`);
    }
  }
  //BROAD GROUND CARRIES A BODY EXACTLY AS BEFORE: slopes, steps, a rock's shoulder, a deck up to its edge
  {
    //a closed wedge rising along x, both windings met elsewhere
    const wedge = (deg) => { const h = 4 * Math.tan(deg * Math.PI / 180);
      return { positions: Float32Array.from([0,0,-2, 0,0,2, 4,0,-2, 4,0,2, 4,h,-2, 4,h,2]),
               indices: Uint32Array.from([0,2,3, 0,3,1,  0,1,5, 0,5,4,  2,4,5, 2,5,3,  0,4,2,  1,3,5]) }; };
    for(const deg of [15, 30, 40]){
      const w = wedge(deg); OP.setRouteMeshes([{ pathId: 'ramp', positions: w.positions, indices: w.indices }]);
      let bad = 0, asked = 0;
      for(let x = 0.5; x < 3.5; x += 0.13) for(let z = -1.7; z < 1.7; z += 0.31){
        const a = OP.groundAt(null, x, z, 9), b = OP.groundAt(null, x, z, 9, B); asked++;
        if(!a || !b || !near(a.y, b.y, 1e-6)) bad++;
      }
      check(!bad, `a ${deg} degree ramp carries a body everywhere (${asked - bad}/${asked})`);
    }
    const steps = []; for(let k = 0; k < 8; k++) steps.push([40 + k * 0.3, 44, 0, 0.17 * (k + 1), 49, 51]);
    const st = tris(steps); OP.setRouteMeshes([{ pathId: 'stairs', positions: st.positions, indices: st.indices }]);
    let bad = 0;
    for(let x = 40.01; x < 42.3; x += 0.013){ const a = OP.groundAt(null, x, 50.03, 9), b = OP.groundAt(null, x, 50.03, 9, B); if(!a || !b || !near(a.y, b.y, 1e-5)) bad++; }
    check(!bad, `every tread of a staircase carries a body, lip included (${bad} misses)`);
    const slab = tris([[40, 60, 1.0, 1.3, 49, 51]]); OP.setRouteMeshes([{ pathId: 'deck', positions: slab.positions, indices: slab.indices }]);
    const e1 = OP.groundAt(null, 50, 50.98, 1.75, B), e2 = OP.groundAt(null, 50, 51.02, 1.75, B);
    check(e1 && near(e1.y, 1.3, 1e-3), 'a deck carries a body right up to its edge');
    check(!e2, '...and not one whose centre is past it');
  }
  //A KIT DECK TOO HIGH TO STEP ONTO (its top 1.3, its underside 1.0, the body reaching 1.2): its
  //underside is not footing. One-sided pieces have no inside, and carry exactly as before.
  {
    const ask = (t, y, o, x, z) => { OP.setRouteMeshes([{ pathId: 'k', positions: t.positions, indices: t.indices }]); return OP.groundAt(null, x ?? 50.1, z ?? 50.3, y, o); };
    const drop = (t, faces) => ({ positions: t.positions, indices: t.indices.filter((_, i) => !faces.includes(Math.floor(i / 6) % 6)) });
    for(const flip of [false, true]) for(const o of [undefined, B]){
      const who = (o ? 'a body' : 'a foot') + (flip ? ', reversed winding' : '');
      const deck = tris([[40, 50, 1, 1.3, 49, 51], [50, 60, 1, 1.3, 49, 51]], flip);      //two pieces end to end
      check(!ask(deck, 1.2, o) && !ask(deck, 1.2, o, 50, 50), `${who}: not stood on a kit deck's underside`);
      check(near(ask(deck, 1.75, o)?.y ?? 0, 1.3, 1e-3), '...and carried by its top');
      check(!ask(drop(deck, [0, 1]), 1.2, o), '...nor with its end faces missing');
      const lapped = tris([[40, 50.5, 1, 1.3, 49, 51], [49.5, 60, 1, 1.3, 49, 51]], flip);
      check(!ask(lapped, 1.2, o), '...nor where two pieces overlap');
      //faces 3 (y1) and 2 (y0) of tris' box list: a plank with no underside, over ballast
      const both = tris([[40, 60, 0, 0.4, 48.8, 51.2], [40, 60, 2, 2.1, 49, 51]], flip);
      const plank = { positions: both.positions, indices: both.indices.filter((_, i) => !(i >= 36 && Math.floor((i - 36) / 6) !== 3)) };
      check(near(ask(plank, 0.85, o)?.y ?? 0, 0.4, 1e-3), 'under a one-sided plank, the ballast still carries');
      check(near(ask(plank, 2.5, o)?.y ?? 0, 2.1, 1e-3), '...and the plank carries from above');
      const under = tris([[40, 60, 0, 0.4, 48.8, 51.2], [40, 60, 3, 3.3, 49, 51]], flip);
      check(near(ask(under, 0.85, o)?.y ?? 0, 0.4, 1e-3), 'under a high closed deck, too');
    }
    //cost: a 2 km line of 4 000 pieces
    const many = []; for(let k = 0; k < 4000; k++) many.push([k * 0.5, k * 0.5 + 0.45, 0, 0.3, -1, 1]);
    const line = tris(many); OP.setRouteMeshes([{ pathId: 'long', positions: line.positions, indices: line.indices }]);
    const b0 = performance.now(); OP.routeMeshCount(); const build = performance.now() - b0;
    const q0 = performance.now(); for(let k = 0; k < 2000; k++) OP.groundAt(null, k * 0.9 + 0.1, 0.2, 0.7, B);
    const per = (performance.now() - q0) / 2000;
    check(per < 0.2, `a 48 000 triangle route: built in ${build.toFixed(0)} ms, ${per.toFixed(4)} ms per body query`);
  }
  const seen = [];
  const QC = ALand.runtime.terrain.NavmeshQueryCore, base = { getHeightAt: () => 0, getNormalAt: () => ({ x: 0, y: 1, z: 0 }), surfaces: [],
    navAt: () => null, refProfile: { stepUpM: 0.45 }, objectGroundAt: (x, z, lim, sup) => { seen.push(sup); return null; } };
  QC.groundAt(base, 0, 0, { fromY: 0, supportM: 0.15 }); QC.groundAt(base, 0, 0, { fromY: 0 });
  check(seen[0] === 0.15 && !seen[1], 'getGroundAt hands a body\'s supportM to the object footing, and nothing for a foot');
  OP.setRouteMeshes([]);
  check(OP.groundAt(null, 50, 50, 0.85) === null && OP.routeMeshCount() === 0, 'cleared: the route is gone');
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
