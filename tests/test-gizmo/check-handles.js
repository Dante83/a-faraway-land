//check-handles.js — the editor rules layered on top of the ported geometry.
//
//Three things that are easy to get wrong and invisible until someone loses work:
//  1. SNAPPING. The handles have to obey the same grid/angle options as the bare ground drag,
//     or "Move along X" quietly ignores the grid the rest of the editor is honouring.
//  2. ROTATION ROUTING. A light has no Euler tilt — its orientation IS aim + roll — so the X/Z
//     arcs must write dPitch/dRoll there and dTiltX/dTiltZ for objects.
//  3. HANDLE VISIBILITY. A ground-glued (relative-Y) selection must never be offered a Y
//     handle: dy would file an op that moves nothing, which reads as a broken gizmo.
const { loadGizmo, ok, near, done } = require('./common.js');

const G = loadGizmo();
const tv = () => G.B.ui.toolValues;

console.log('--- grid snap: per-tool Grid option ---');
{
  G.B.ui.toolValues = { snap: 'Grid', gridSize: 4, gridOffset: 0 };
  G.B.snap = { step: 0, offset: 0 };
  const cfg = G._gzSnapCfg();
  ok(!!cfg, 'per-tool Grid produces a snap config');
  near(cfg.g, 4, 0, 'grid size is the per-tool value');
  //A delta is snapped so PIVOT + delta lands on the absolute world grid — that is what keeps a
  //Grid Offset meaningful and preserves the selection's internal arrangement.
  near(G._gzSnapDelta(10, 1.2, cfg), 2, 1e-12, 'pivot 10 + 1.2 snaps to 12 (delta 2)');
  near(G._gzSnapDelta(10, 0.5, cfg), 2, 1e-12, 'pivot 10 + 0.5 rounds up to 12');
  near(G._gzSnapDelta(10, -1.2, cfg), -2, 1e-12, 'negative deltas snap too');
  near(G._gzSnapDelta(10, 0, cfg), 2, 1e-12, 'an already-off-grid pivot is pulled onto it');
}

console.log('\n--- grid snap: grid offset shifts where things land ---');
{
  G.B.ui.toolValues = { snap: 'Grid', gridSize: 4, gridOffset: 1 };
  const cfg = G._gzSnapCfg();
  //Offset 1, size 4 => the lattice is …, -3, 1, 5, 9, … Each target snaps to its nearest rung.
  near(G._gzSnapDelta(0, 2.4, cfg), 1, 1e-12, '2.4 snaps down to the rung at 1');
  near(G._gzSnapDelta(0, 3.4, cfg), 5, 1e-12, '3.4 snaps up to the rung at 5');
  near(G._gzSnapDelta(0, -1.0, cfg), 1, 1e-12, 'a leftward drag still lands on a rung');
}

console.log('\n--- grid snap: global centre-strip Snap ---');
{
  G.B.ui.toolValues = {};
  G.B.snap = { step: 10, offset: 0 };
  const cfg = G._gzSnapCfg();
  ok(!!cfg, 'global snap step produces a config');
  near(cfg.g, 10, 0, 'global step is used when no per-tool Grid is set');
  near(G._gzSnapDelta(0, 3, cfg), 0, 1e-12, '3m of drag on a 10m grid stays put');
  near(G._gzSnapDelta(0, 7, cfg), 10, 1e-12, '7m of drag on a 10m grid jumps to 10');
}

console.log('\n--- no snap configured ---');
{
  G.B.ui.toolValues = {};
  G.B.snap = { step: 0, offset: 0 };
  ok(G._gzSnapCfg() === null, 'no snap sources => null config');
  near(G._gzSnapDelta(10, 1.234, null), 1.234, 1e-12, 'a null config passes the delta through');
}

console.log('\n--- angle snap ---');
{
  G.B.ui.toolValues = { angleSnap: 'On', angle: 15, angleStart: 0 };
  const d = Math.PI / 180;
  near(G._gzSnapAngle(20 * d), 15 * d, 1e-12, '20° snaps to 15°');
  near(G._gzSnapAngle(23 * d), 30 * d, 1e-12, '23° snaps to 30°');
  near(G._gzSnapAngle(-20 * d), -15 * d, 1e-12, 'negative angles snap symmetrically');
  G.B.ui.toolValues = { angleSnap: 'On', angle: 90, angleStart: 45 };
  near(G._gzSnapAngle(50 * d), 45 * d, 1e-12, 'Angle Start offsets the lattice (45, 135 …)');
  G.B.ui.toolValues = { angleSnap: 'Off', angle: 15 };
  near(G._gzSnapAngle(20 * d), 20 * d, 1e-12, 'snap off leaves the angle alone');
}

console.log('\n--- rotation axis routing ---');
{
  const objProv = {};                                        //no rotKeys => object default
  const lightProv = { rotKeys: { X: 'dPitch', Z: 'dRoll' } };
  const one = { prov: objProv, ids: ['a'] };
  const many = { prov: objProv, ids: ['a', 'b'] };

  let p = {};
  G._gzApplyRot(p, one, 'y', 1.1);
  near(p.dAngle, 1.1, 1e-12, 'Y arc writes dAngle');
  ok(!p.keepFacing, 'a single object spins in place (no keepFacing)');

  p = {};
  G._gzApplyRot(p, many, 'y', 1.1);
  ok(p.keepFacing === true, 'multi-select orbits the hotspot without self-spinning');

  p = {};
  G._gzApplyRot(p, one, 'x', 0.4);
  near(p.dTiltX, 0.4, 1e-12, 'X arc writes dTiltX for objects');
  ok(p.dAngle === undefined, 'an off-axis arc carries no yaw');

  p = {};
  G._gzApplyRot(p, one, 'z', 0.4);
  near(p.dTiltZ, 0.4, 1e-12, 'Z arc writes dTiltZ for objects');

  p = {};
  G._gzApplyRot(p, { prov: lightProv, ids: ['l'] }, 'x', 0.4);
  near(p.dPitch, 0.4, 1e-12, 'X arc writes dPitch for lights');
  ok(p.dTiltX === undefined, 'lights never get an Euler tilt');

  p = {};
  G._gzApplyRot(p, { prov: lightProv, ids: ['l'] }, 'z', 0.4);
  near(p.dRoll, 0.4, 1e-12, 'Z arc writes dRoll for lights');
}

console.log('\n--- handle visibility: move ---');
{
  const groundGlued = { verticalOK: () => false, hasScale: true };
  const canLift = { verticalOK: () => true, hasScale: true };
  G.B.ui.toolId = 'move';

  G.B.ui.toolValues = {};
  let s = G._gzVisibleSet(groundGlued);
  ok(s.tx && s.tz && s.pxz, 'ground-glued: X/Z arrows + the ground plane quad');
  ok(!s.ty && !s.pxy && !s.pyz, 'ground-glued: NO Y arrow and no vertical plane quads');

  s = G._gzVisibleSet(canLift);
  ok(s.tx && s.ty && s.tz, 'liftable: all three arrows');
  ok(s.pxz && s.pxy && s.pyz, 'liftable: all three plane quads');

  //An axis lock means the user already committed to a direction; offering handles the lock
  //would silently override is worse than offering none.
  G.B.ui.toolValues = { axis: 'X' };
  s = G._gzVisibleSet(canLift);
  ok(s.tx && !s.ty && !s.tz, 'Axis=X shows the X arrow alone');
  ok(!s.pxz && !s.pxy && !s.pyz, 'Axis=X hides every plane quad');

  G.B.ui.toolValues = { axis: 'Y' };
  ok(G._gzVisibleSet(canLift).ty === 1, 'Axis=Y shows the Y arrow when the selection can lift');
  ok(!G._gzVisibleSet(groundGlued).ty, 'Axis=Y shows nothing when it cannot');

  G.B.ui.toolValues = {};
  G.B.ui.toolId = 'duplicate';
  s = G._gzVisibleSet(canLift);
  ok(s.tx && s.tz, 'duplicate gets the translate handles too');
}

console.log('\n--- handle visibility: rotate + scale ---');
{
  const withScale = { verticalOK: () => true, hasScale: true };
  const noScale = { verticalOK: () => true, hasScale: false };
  G.B.ui.toolValues = {};

  G.B.ui.toolId = 'rotate';
  let s = G._gzVisibleSet(withScale);
  ok(s.rx && s.ry && s.rz, 'rotate shows all three arcs');
  ok(s.pivot === 1, 'rotate shows the movable pivot knob');
  ok(!s.tx && !s.su, 'rotate shows no translate or scale handles');

  G.B.ui.toolId = 'scale';
  const objects = { kind: 'objects', verticalOK: () => true, hasScale: true };
  s = G._gzVisibleSet(objects);
  ok(s.sx && s.sy && s.sz, 'objects get three PER-AXIS scale stalks');
  ok(s.su === 1, 'objects also get the uniform centre box');
  ok(!s.rx && !s.tx, 'scale shows nothing else');
  //In-place scale (the default) grows each object about its own centre and ignores the pivot,
  //so a draggable hotspot there is noise — and it would sit inside the uniform box.
  ok(!s.pivot, 'in-place scale hides the pivot knob');
  G.B.ui.toolValues = { scaleMode: 'Group' };
  ok(G._gzVisibleSet(objects).pivot === 1, 'Group scale shows the pivot knob, which it needs');
  G.B.ui.toolValues = {};

  //Sound/lighting scale means "resize the light's or emitter's natural size" — one number, no
  //scaleXYZ on the record — so they get the uniform box and no per-axis stalks.
  const lights = { kind: 'lighting', verticalOK: () => true, hasScale: true };
  s = G._gzVisibleSet(lights);
  ok(s.su === 1, 'lights get the uniform scale box');
  ok(!s.sx && !s.sy && !s.sz, 'lights get NO per-axis stalks (no scaleXYZ on a light)');

  //Sound emitters and routes have no size to scale — nothing must appear for them.
  ok(Object.keys(G._gzVisibleSet(noScale)).length === 0, 'a provider without scale shows no scale handles');

  G.B.ui.toolId = 'select';
  ok(Object.keys(G._gzVisibleSet(withScale)).length === 0, 'the Pick tool shows no handles at all');
  G.B.ui.toolId = 'marquee';
  ok(Object.keys(G._gzVisibleSet(withScale)).length === 0, 'marquee shows no handles at all');
}

done('check-handles');
