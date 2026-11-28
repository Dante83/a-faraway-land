//check-colliders — placed objects are solid (2026-10-14).
//
//"I could walk right through the rocks and trees." Nothing collided with a placed object: the
//controllers only stopped at a step-up too tall to climb, and the navmesh's BLOCKED cells are too
//coarse for a trunk and skip foliage on purpose. ObjectColliders gives every placed object a
//proxy — a shrunk box for rocks and walls, a MEASURED trunk cylinder for anything that sways —
//placed with the instancer's own cached matrix, and pushes a walking body out of it.
const { loadRuntime, check, near, finish } = require('./common');
const ALand = loadRuntime();
const OC = ALand.runtime.ObjectColliders;

//--- fixtures -------------------------------------------------------------------------------
//A point-cloud "mesh" (only the position attribute is read).
function geo(points){ return { attributes: { position: { count: points.length / 3, array: Float32Array.from(points) } } }; }
function boxPts(x0, x1, y0, y1, z0, z1){
  const p = [];
  for(const x of [x0, x1]) for(const y of [y0, y1]) for(const z of [z0, z1]) p.push(x, y, z);
  return p;
}
//A tree: a 0.3 m trunk up to 3 m, a 3 m canopy above it.
function treePts(){
  const p = [];
  for(let k = 0; k < 64; k++){
    const a = k / 64 * Math.PI * 2;
    for(const y of [0, 0.5, 1.0, 2.0, 3.0]) p.push(0.3 * Math.cos(a), y, 0.3 * Math.sin(a));
    for(const y of [3.5, 5, 6]) p.push(3 * Math.cos(a), y, 3 * Math.sin(a));
  }
  return p;
}
//Column-major instance matrix: yaw θ about +Y, uniform scale s, position (x,y,z) — what
//ObjectInstancer._instanceXform composes.
function xform(x, y, z, yaw, s){
  const c = Math.cos(yaw || 0), n = Math.sin(yaw || 0); s = s || 1;
  return [c * s, 0, -n * s, 0,  0, s, 0, 0,  n * s, 0, c * s, 0,  x, y, z, 1];
}
//A fake instancer holding one asset placed at each transform. `grounded` false = not placed yet.
function world(assets){
  const by = {};
  assets.forEach((a, k) => {
    const insts = a.at.map((t, i) => ({ id: a.id + '-' + i, assetId: a.id, x: t[0], z: t[2], scale: t[4] || 1 }));
    const xf = new Float32Array(insts.length * 16);
    a.at.forEach((t, i) => xf.set(xform(t[0], t[1], t[2], t[3], t[4]), i * 16));
    by[a.id] = { assetId: a.id, assetRef: { config: a.cfg || {} }, protos: [{ geometry: geo(a.pts), cl: null }],
                 baseScale: 1, insts, xf, _xfSrc: a.grounded === false ? [] : insts.slice(), _ungrounded: [] };
  });
  return { _byAsset: by };
}
const BODY = { radius: 0.3, fromY: 0, height: 1.7, stepUpM: 0.35 };

//--- 1. which proxy ---------------------------------------------------------------------------
{
  check(OC.colliderKindOf({}, 2) === 'box', 'a solid asset collides as a box');
  check(OC.colliderKindOf({ wind: true }, 8) === 'trunk', 'anything that sways is a trunk (not a box round the canopy)');
  check(OC.colliderKindOf({ collider: 'trunk' }, 2) === 'trunk' && OC.colliderKindOf({ collider: 'capsule' }, 2) === 'trunk',
        'Trunk (and the old Capsule) ask for a trunk');
  check(OC.colliderKindOf({ collider: 'none' }, 8) === 'none', 'None means none');
  check(OC.colliderKindOf({}, 0.3) === 'none', 'grass-height things are walked through');

  const t = OC.measure([{ geometry: geo(treePts()), cl: null }], { wind: true }, 1);
  check(t.kind === 'trunk' && near(t.r, 0.3, 0.02), `the trunk radius is measured from the trunk, not the canopy (${t.r.toFixed(3)} m)`);
  const t2 = OC.measure([{ geometry: geo(treePts()), cl: null }], { wind: true, colliderRadiusM: 0.5 }, 1);
  check(near(t2.r, 0.5, 1e-6), 'a Radius override wins');
  const b = OC.measure([{ geometry: geo(boxPts(-1, 1, 0, 1.5, -2, 2)), cl: null }], {}, 1);
  check(b.kind === 'box' && near(b.hx, OC.BOX_SHRINK, 1e-6) && near(b.hz, 2 * OC.BOX_SHRINK, 1e-6),
        'a box proxy is the bounds, shrunk a little in plan');
}

//--- 2. pushing out of a box (axis-aligned and yawed) -----------------------------------------
{
  const W = world([{ id: 'rock', pts: boxPts(-1, 1, 0, 1.5, -1, 1), at: [[10, 0, 10, 0]] }]);
  const edge = 10 + OC.BOX_SHRINK;           //the shrunk face
  const r = OC.resolve(W, edge + 0.1, 10, BODY);
  check(r.hit && near(r.x, edge + 0.3, 1e-3) && near(r.z, 10, 1e-6), `walking into a rock's face stops 1 radius off it (x ${r.x.toFixed(3)})`);
  check(near(r.nx, 1, 1e-6) && near(r.nz, 0, 1e-6), 'and the contact normal points out of that face');
  const inside = OC.resolve(W, 10.2, 10.05, BODY);
  check(inside.hit && inside.x > edge + 0.29, 'a body that ended up INSIDE goes out through the nearest face');
  check(!OC.resolve(W, edge + 0.31, 10, BODY).hit, 'clear of it: no contact');

  //45° yaw: the corner now points along +X, at distance √2·0.85 from the centre.
  const Y = world([{ id: 'rock', pts: boxPts(-1, 1, 0, 1.5, -1, 1), at: [[0, 0, 0, Math.PI / 4]] }]);
  const corner = Math.SQRT2 * OC.BOX_SHRINK;
  const ry = OC.resolve(Y, corner + 0.2, 0, BODY);
  check(ry.hit && near(Math.hypot(ry.x - corner, ry.z), 0.3, 1e-3), 'a yawed rock pushes off its CORNER, by exactly the radius');
  const rf = OC.resolve(Y, 0.7, 0.7, BODY);   //0.99 m out along the face normal: inside 0.85 + 0.3
  const faceD = (rf.x + rf.z) / Math.SQRT2;
  check(rf.hit && near(faceD, OC.BOX_SHRINK + 0.3, 1e-3), 'and off its rotated FACE along the face normal');
}

//--- 3. trees ---------------------------------------------------------------------------------
{
  const W = world([{ id: 'oak', cfg: { wind: true }, pts: treePts(), at: [[5, 0, 5, 0]] }]);
  const r = OC.resolve(W, 5.4, 5, BODY);
  check(r.hit && near(r.x - 5, 0.3 + 0.3, 0.03), `a tree stops you at its trunk (${(r.x - 5).toFixed(3)} m from the centre), not at its canopy`);
  check(!OC.resolve(W, 6.5, 5, BODY).hit, 'under the canopy, clear of the trunk: no contact');
  const big = world([{ id: 'oak', cfg: { wind: true }, pts: treePts(), at: [[5, 0, 5, 0, 2]] }]);
  check(near(OC.resolve(big, 5.4, 5, BODY).x - 5, 0.6 + 0.3, 0.05), 'a tree placed at 2× has a 2× trunk');
}

//--- 4. the vertical test ----------------------------------------------------------------------
{
  const arch = world([{ id: 'beam', pts: boxPts(-1, 1, 2.5, 3, -1, 1), at: [[0, 0, 0, 0]] }]);
  check(!OC.resolve(arch, 0, 0, BODY).hit, 'walk UNDER something whose bottom is above your head');
  check(OC.resolve(arch, 0, 0, { ...BODY, fromY: 1.5 }).hit, '…but not when you are up at its height');
  const step = world([{ id: 'slab', pts: boxPts(-1, 1, 0, 0.6, -1, 1), at: [[0, 0, 0, 0]] }]);
  check(!OC.resolve(step, 0.5, 0, { ...BODY, fromY: 0.3 }).hit, 'a top within Step Up of your feet is stepped onto, not walked into');
  check(OC.resolve(step, 0.5, 0, BODY).hit, '…and is a wall from further below');
}

//--- 5. two at once, and what is not there yet -----------------------------------------------
{
  //Two rocks meeting at a right angle; the body starts in the corner, overlapping both.
  const pts = boxPts(-1, 1, 0, 2, -1, 1);
  const W = world([{ id: 'wall', pts, at: [[0, 0, 0, 0], [2 * OC.BOX_SHRINK, 0, 2 * OC.BOX_SHRINK, 0]] }]);
  const r = OC.resolve(W, OC.BOX_SHRINK + 0.1, OC.BOX_SHRINK + 0.1, BODY);
  check(r.hit && isFinite(r.x) && isFinite(r.z), 'pressed into two proxies at once: a finite answer');
  check(!OC.resolve(W, r.x, r.z, { ...BODY, radius: 0.299 }).hit, 'and it is clear of both');

  const ghost = world([{ id: 'rock', pts: boxPts(-1, 1, 0, 1.5, -1, 1), at: [[0, 0, 0, 0]], grounded: false }]);
  check(!OC.resolve(ghost, 0.5, 0, BODY).hit, 'an instance the instancer has not placed yet is not there');
  check(OC.resolve(null, 1, 2, BODY).x === 1, 'no instancer: the body keeps its position');
}

//--- 6. Collides: Auto / Solid / Phantom, and the folder's say ---------------------------------
{
  const OL = ALand.runtime.ObjectLibrary;
  check(OL.collidesOf({ config: {} }) === 'auto', 'nothing set: Auto');
  check(OL.collidesOf({ config: { collider: 'none' } }) === 'phantom', 'the older Collider "None" reads as Phantom');
  OL.folderRule = (id) => ({ grass: 'phantom', walls: 'solid' })[id] || 'auto';
  check(OL.collidesOf({ folder: 'grass', config: {} }) === 'phantom', 'an asset in a Phantom folder is phantom');
  check(OL.collidesOf({ folder: 'grass', config: { collides: 'solid' } }) === 'solid', "…unless it picked its own");
  check(OL.collidesOf({ folder: 'grass', config: { collides: 'auto' } }) === 'auto', "…and Auto is a pick too");

  const rock = { id: 'rock', pts: boxPts(-1, 1, 0, 1.5, -1, 1), at: [[0, 0, 0, 0]] };
  const W = world([rock]);
  W._byAsset.rock.assetRef.folder = 'grass';
  check(!OC.resolve(W, 0.9, 0, BODY).hit, 'a placed rock filed under a Phantom folder: walk through it');
  W._byAsset.rock.assetRef.folder = 'walls';
  check(OC.resolve(W, 0.9, 0, BODY).hit, 'moved to another folder, it is solid again on the very next query');

  //Solid overrides the shape rules' "no": a short thing, and grass with no trunk.
  const pebble = world([{ id: 'p', cfg: { collides: 'solid' }, pts: boxPts(-0.5, 0.5, 0, 0.45, -0.5, 0.5), at: [[0, 0, 0, 0]] }]);
  check(OC.measure(pebble._byAsset.p.protos, { collides: 'solid' }, 1).kind === 'box', 'Solid: even something under the undergrowth height collides');
  OL.folderRule = null;
}

//--- the navmesh blocker is the collider's footprint, not the bounding box (2026-11-09) ----------------
//The bake turned every non-foliage asset's WHOLE bounding box into BLOCKED cells: a tree whose
//leaves were not flagged foliage walled off its canopy, a clump of grass a metres-wide cell.
{
  const cutout = { alphaTest: 0.5, userData: {} }, opaque = { userData: {} };
  const ring = (r, ys, cx) => { const p = []; for(let k = 0; k < 24; k++){ const a = k / 24 * Math.PI * 2; for(const y of ys) p.push((cx || 0) + r * Math.cos(a), y, r * Math.sin(a)); } return p; };
  //a tree, its trunk 1 m off the model's origin along +X: opaque trunk, cutout canopy (two meshes)
  const tree = [{ geometry: geo(ring(0.2, [0, 1, 2.5], 1)), material: opaque, cl: null }, { geometry: geo(ring(3, [2.5, 4, 5.5], 1)), material: cutout, cl: null }];
  const shape = OC.measure(tree, {}, 1);
  const fp = OC.footprint(shape, 1, [1, 1, 1], 0);
  check(fp && fp.sx < 0.6 && fp.sz < 0.6, `a tree blocks about its trunk (${fp && fp.sx.toFixed(2)} m), not its 6 m canopy`);
  check(fp && near(fp.dx, 1, 0.05) && near(fp.dz, 0, 0.05), 'centred on the trunk, not on the model origin');
  const turned = OC.footprint(shape, 1, [1, 1, 1], Math.PI / 2);
  check(near(turned.dx, 0, 0.05) && near(turned.dz, -1, 0.05), 'and yawed the way the instancer turns the model (Ry: +X goes to -Z)');
  const big = OC.footprint(shape, 2, [1.5, 1, 1.5], 0);
  check(near(big.dx, 3, 0.15) && near(big.sx, fp.sx * 3, 0.02), 'config.scale and the instance scale both apply');
  //grass cards: no blocker at all
  const cards = [{ geometry: geo(ring(0.45, [0, 0.8])), material: cutout, cl: null }];
  check(OC.footprint(OC.measure(cards, {}, 1), 1, [1, 1, 1], 0) === null, 'see-through grass blocks no navmesh cell');
  //a material that turns cutout later changes the cache key (the old solid proxy is not kept)
  const later = { userData: {} }, protos = [{ geometry: geo(ring(0.45, [0, 0.8])), material: later, cl: null }];
  const k1 = OC.seeThroughSig(protos); later.alphaTest = 0.5;
  check(OC.seeThroughSig(protos) !== k1, 'a material turning cutout changes the collider cache key');
}

//--- the bakes' boxes use the size AS DRAWN (2026-11-09) ----------------------------------------------
//asset.size is the raw scene's box in model units; the navmesh / light / sound bakes multiplied it by
//the instance scale only: an asset imported at 0.3 baked a box 3.3x too big (walls a few feet out).
{
  const OLib = ALand.runtime.ObjectLibrary;
  const m = OLib.metricSizeOf({ size: { x: 10, y: 20, z: 4 }, config: { scale: 0.3 } });
  check(near(m.x, 3) && near(m.y, 6) && near(m.z, 1.2), 'config.scale applies to the baked size');
  const z = OLib.metricSizeOf({ size: { x: 1, y: 2, z: 5 }, config: { upAxis: 'z' } });
  check(near(z.y, 5) && near(z.z, 2), 'a Z-up model is stood up: its Z extent is the height');
  check(OLib.metricSizeOf({ config: {} }) === null, 'no size, no box');
}

//--- an arch's pieces block one by one, at their own heights (2026-11-09) ------------------------------
//One box round the whole arch walled its opening off. With Collision-tab pieces (pillars + lintel), each
//piece is a blocker at its own height: the bake's vertical test then lets a body under the lintel.
{
  //the drawn arch: 4 m wide, 3 m tall (model units = metres), its base at y 0
  const archPts = [-2, 0, -0.3, 2, 0, -0.3, -2, 3, 0.3, 2, 3, 0.3];
  const cfg = { collider: 'parts', colliderParts: [
    { type: 'box', offset: [-1.6, -0.5, 0], size: [0.8, 2.0, 0.6] },    //left pillar: y 0..2 (bounds centre is y 1.5)
    { type: 'box', offset: [1.6, -0.5, 0], size: [0.8, 2.0, 0.6] },     //right pillar
    { type: 'box', offset: [0, 1.0, 0], size: [4.0, 1.0, 0.6] } ] };    //lintel: y 2..3
  const shape = OC.measure([{ geometry: geo(archPts), cl: null }], cfg, 1);
  const fps = OC.footprints(shape, 1, [1, 1, 1], 0);
  check(fps.length === 3, 'one blocker per piece (' + fps.length + ')');
  check(near(fps[0].dx, -1.6, 1e-6) && near(fps[0].dy, 0, 1e-6) && near(fps[0].sy, 2, 1e-6), 'a pillar: at its place, on the ground, 2 m tall');
  check(near(fps[2].dy, 2, 1e-6) && near(fps[2].sy, 1, 1e-6) && near(fps[2].sx, 4, 1e-6), 'the lintel: 2 m up, 1 m deep');
  check(OC.footprints(OC.measure([{ geometry: geo(archPts), cl: null }], {}, 1), 1, [1, 1, 1], 0).length === 1, 'no pieces: one footprint, as before');
}

//--- primitives authored at another import scale ride along with the model (David, 2026-11-27) ----------------
//obj-93: a bone kit imported in centimetres (huge), a box fitted at import scale 1, then the asset scaled to 0.01
//to fit: the box stayed 170 m in metres, a 180 x 257 x 266 m invisible wall around a 1.7 m bone.
{
  const bonePts = boxPts(-85, 85, 0, 170, -20, 20);                      //raw model units (cm): 170 x 170 x 40
  const box = { type: 'box', offset: [0, 0, 0], size: [170, 170, 40] }; //fitted at scale 1: metres = raw units
  const at = (cfg, bs) => { const sh = OC.measure([{ geometry: geo(bonePts), cl: null }], cfg, bs); return [(sh.maxX - sh.minX) * bs, sh.partsCarry]; };
  const [legacyW, legacyK] = at({ collider: 'parts', colliderParts: [box] }, 0.01);
  check(near(legacyW, 1.7, 1e-6) && legacyK === 0.01, 'an unrecorded list that fits the model at scale 1 rides along: 1.7 m, not 170 (' + legacyW.toFixed(3) + ')');
  const [stampW] = at({ collider: 'parts', colliderParts: [box], colliderPartsScale: 1 }, 0.01);
  check(near(stampW, 1.7, 1e-6), 'a recorded authoring scale carries it the same way');
  const fitted = { type: 'box', offset: [0, 0, 0], size: [1.7, 1.7, 0.4] };   //fitted at 0.01: already metres for it
  const [okW, okK] = at({ collider: 'parts', colliderParts: [fitted] }, 0.01);
  check(near(okW, 1.7, 1e-6) && okK === 1, 'an unrecorded list fitted at the scale it has is left alone');
  const [s1W] = at({ collider: 'parts', colliderParts: [box] }, 1);
  check(near(s1W, 170, 1e-6), 'and at scale 1 nothing changes');
  const [twiceW] = at({ collider: 'parts', colliderParts: [fitted], colliderPartsScale: 0.01 }, 0.02);
  check(near(twiceW, 3.4, 1e-6), 'recorded at 0.01, the asset rescaled to 0.02: twice the size, with the model');
  const plane = OC.measure([{ geometry: geo(bonePts), cl: null }], { collider: 'parts', colliderParts: [{ type: 'plane', offset: [0, 0, 0], size: [170, 0, 40] }], colliderPartsScale: 1 }, 0.01);
  check(near(plane.parts[0].h[1] * 0.01 * 2, 0.06, 1e-6), 'a plane keeps its fixed 6 cm thickness when carried');
  const carried = OC.carryParts([box], 0.01)[0];
  check(near(carried.size[0], 1.7, 1e-9) && near(carried.size[2], 0.4, 1e-9), 'carryParts rewrites a list at the new scale (the editor, before an edit)');
}

finish();
