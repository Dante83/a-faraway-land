//check-drag-math.js — the geometry behind every gizmo handle drag.
//
//These are the functions ported from three-pivot-controls (MIT): the camera-facing axis plane,
//the plane basis, the signed in-plane angle, and the screen-space sizing. They are the part of
//the gizmo with no visual tell when they're subtly wrong — an axis drag that's off by the
//cosine of the view angle still LOOKS like it tracks the cursor, it just doesn't move the
//object the distance the readout claims.
const { loadGizmo, Vector3, Ray, Matrix4, ok, near, done } = require('./common.js');

const G = loadGizmo();
const TOL = 1e-9;

//A perspective camera looking down at the origin from an oblique angle — the ordinary editor
//viewpoint, and the one where a naive "just use the ground plane" drag goes wrong.
function makeCamera(pos) {
  const p = new Vector3(pos[0], pos[1], pos[2]);
  return {
    isPerspectiveCamera: true, fov: 80, zoom: 1,
    getWorldPosition(v) { return v.copy(p); },
    getWorldDirection(v) { return v.copy(new Vector3(0, 0, 0)).sub(p).normalize(); },
    position: p
  };
}
//Point the simulated pointer ray from the camera at a world target.
function rayAt(cam, target) {
  const o = cam.getWorldPosition(new Vector3());
  return new Ray(o, target.clone().sub(o).normalize());
}

const cam = makeCamera([120, 90, 140]);
G.B.director = { camera: cam };
const pivot = new Vector3(0, 0, 0);

console.log('--- axis drag plane ---');
for (const axis of ['x', 'y', 'z']) {
  const dir = G._gzAxisDir(axis);
  const plane = G._gzAxisPlane(dir, pivot);
  //The plane must CONTAIN the axis, or a drag along it would slide off the plane and the
  //projection would shrink as you pull.
  near(plane.normal.dot(dir), 0, 1e-12, axis + ' plane contains the axis');
  near(plane.distanceToPoint(pivot), 0, 1e-12, axis + ' plane passes through the pivot');
  near(plane.normal.length(), 1, 1e-12, axis + ' plane normal is unit');
}

console.log('\n--- axis drag plane: degenerate sightline ---');
//Sighting straight down an axis makes axis x eye zero. The fallback must still give a usable
//plane rather than a NaN normal, or the handle locks up exactly when you look along it.
{
  const downY = makeCamera([0, 200, 0]);
  G.B.director = { camera: downY };
  const plane = G._gzAxisPlane(G._gzAxisDir('y'), pivot);
  ok(Number.isFinite(plane.normal.x) && Number.isFinite(plane.normal.y) && Number.isFinite(plane.normal.z),
    'Y plane normal is finite when sighting down Y', JSON.stringify(plane.normal));
  near(plane.normal.dot(G._gzAxisDir('y')), 0, 1e-12, 'Y plane still contains Y');
  near(plane.normal.length(), 1, 1e-12, 'Y plane normal still unit');
  G.B.director = { camera: cam };
}

console.log('\n--- axis drag round trip ---');
//THE invariant that matters: aim the pointer at a world point that is `d` metres along the
//axis from the pivot, and the drag must report exactly `d`. This is what makes the readout
//honest and the snapping land on the grid.
for (const axis of ['x', 'y', 'z']) {
  const dir = G._gzAxisDir(axis);
  const plane = G._gzAxisPlane(dir, pivot);
  G.state.ray = rayAt(cam, pivot);
  const start = G._gzRayPlane(null, plane);
  ok(!!start, axis + ' start point hits the drag plane');
  for (const d of [7.5, -3.25, 40]) {
    const target = pivot.clone().addScaledVector(dir, d);
    G.state.ray = rayAt(cam, target);
    const point = G._gzRayPlane(null, plane);
    near(G._gzProject(point, start, dir), d, 1e-9, axis + ' drag of ' + d + 'm reports ' + d + 'm');
  }
}

console.log('\n--- off-axis pointer projects onto the axis only ---');
//Drag sideways off the X arrow: the reported delta must be the X component alone, so the
//object slides along X and does not chase the cursor off-axis.
{
  const dir = G._gzAxisDir('x');
  const plane = G._gzAxisPlane(dir, pivot);
  G.state.ray = rayAt(cam, pivot);
  const start = G._gzRayPlane(null, plane);
  //Move 10 along X and 6 sideways WITHIN the drag plane — normal × axis is the only other
  //direction that stays on it, and it's exactly the drift a real off-axis drag produces.
  const side = new Vector3().crossVectors(plane.normal, dir).normalize();
  const target = pivot.clone().addScaledVector(dir, 10).addScaledVector(side, 6);
  G.state.ray = rayAt(cam, target);
  const point = G._gzRayPlane(null, plane);
  near(G._gzProject(point, start, dir), 10, 1e-9, 'sideways drift is discarded, X delta is 10');
}

console.log('\n--- plane basis ---');
for (const axis of ['x', 'y', 'z']) {
  const n = G._gzAxisDir(axis);
  const [t, b] = G._gzBasis(n);
  near(t.length(), 1, TOL, axis + ' tangent is unit');
  near(b.length(), 1, TOL, axis + ' bitangent is unit');
  near(t.dot(b), 0, TOL, axis + ' tangent ⟂ bitangent');
  near(t.dot(n), 0, TOL, axis + ' tangent ⟂ normal');
  near(b.dot(n), 0, TOL, axis + ' bitangent ⟂ normal');
  //Right-handed: t × b must be +n, or every rotate arc would spin backwards.
  const cross = new Vector3().crossVectors(t, b);
  near(cross.dot(n), 1, 1e-12, axis + ' basis is right-handed (t × b = +n)');
}

console.log('\n--- signed angle in plane ---');
{
  const n = G._gzAxisDir('y');
  const [t, b] = G._gzBasis(n);
  const center = new Vector3(0, 0, 0);
  near(G._gzAngleIn(center.clone().addScaledVector(t, 5), center, t, b), 0, TOL, 'along tangent = 0');
  near(G._gzAngleIn(center.clone().addScaledVector(b, 5), center, t, b), Math.PI / 2, TOL, 'along bitangent = +90°');
  near(G._gzAngleIn(center.clone().addScaledVector(b, -5), center, t, b), -Math.PI / 2, TOL, 'against bitangent = -90°');
  //Radius must not affect the angle — a rotate drag has to feel the same near and far.
  const far = center.clone().addScaledVector(t, 3).addScaledVector(b, 3);
  const nearP = center.clone().addScaledVector(t, 0.3).addScaledVector(b, 0.3);
  near(G._gzAngleIn(far, center, t, b), G._gzAngleIn(nearP, center, t, b), TOL, 'angle is radius-independent');
}

console.log('\n--- screen-space sizing ---');
//The bug this replaced: the gizmo was built at a fixed 6 metres, so it was a speck when you
//pulled back over a valley and swallowed the screen up close. Apparent size must be constant.
{
  const scales = [];
  for (const dist of [20, 200, 2000]) {
    const c = makeCamera([0, dist, 0]);
    G.B.director = { camera: c };
    let applied = null;
    G.B._objGizmo = { visible: true, position: new Vector3(0, 0, 0), scale: { setScalar(v) { applied = v; } } };
    G._tickGizmoScale();
    ok(applied !== null && applied > 0, 'scale applied at distance ' + dist);
    //Arm length as a fraction of the viewport half-height at that distance.
    const halfHeight = dist * Math.tan((80 * Math.PI / 180) / 2);
    scales.push((applied * 6) / halfHeight);
  }
  near(scales[0], scales[1], 1e-9, 'apparent size constant from 20m to 200m');
  near(scales[1], scales[2], 1e-9, 'apparent size constant from 200m to 2000m');
  ok(scales[0] > 0.1 && scales[0] < 0.8, 'arm is a sane fraction of the half-height',
    'got ' + scales[0].toFixed(3));
}

console.log('\n--- ray behind the plane returns null ---');
//Callers hold the last good payload rather than snapping when this happens; if it silently
//returned a point instead, a drag past the horizon would teleport the selection.
{
  G.B.director = { camera: cam };
  const plane = G._gzPlaneThrough(G._gzAxisDir('y'), pivot);
  G.state.ray = new Ray(new Vector3(0, 50, 0), new Vector3(0, 1, 0));  //aimed away
  ok(G._gzRayPlane(null, plane) === null, 'ray pointing away from the plane returns null');
}

console.log('\n--- rotate ring orientation ---');
//Dante's report was "they're not properly axis aligned, it's like they slid to the wrong
//position". These checks pin the thing that claim is about: each half-arc's NORMAL must sit
//exactly on its world axis (that's what makes the ring mean "rotation about A"), and its
//visible midpoint must face the camera (that's what stops three rings reading as a tangle).
//If those hold, an off-looking ring is projective distortion from gizmo size + lens, not a
//misaligned axis — which is why GZ_SCREEN dropped from 0.3 to 0.15.
{
  G.B.director = { camera: cam };
  //Several viewpoints, including two that sight nearly straight down an axis.
  const eyes = [
    new Vector3(1, 1, 1).normalize(),
    new Vector3(0, 1, 0),            //straight down Y: the Y ring is edge-on
    new Vector3(1, 0, 0),            //straight down X
    new Vector3(-0.3, 0.7, -0.65).normalize()
  ];
  for (const eye of eyes) {
    const tag = '[eye ' + eye.x.toFixed(2) + ',' + eye.y.toFixed(2) + ',' + eye.z.toFixed(2) + ']';
    for (const axis of ['x', 'y', 'z']) {
      const m = G._gzRingBasis(axis, eye, new Matrix4());
      const localX = m.col(0), localY = m.col(1), localZ = m.col(2);
      const world = G._gzAxisDir(axis);
      //THE alignment claim: local +Z (the arc's normal) IS the world axis.
      near(localZ.dot(world), 1, 1e-12, tag + ' ' + axis + ' arc normal is the world ' + axis + ' axis');
      //Orthonormal and right-handed, or the arc would be sheared or mirrored.
      near(localX.length(), 1, 1e-12, tag + ' ' + axis + ' basis X is unit');
      near(localY.length(), 1, 1e-12, tag + ' ' + axis + ' basis Y is unit');
      near(localX.dot(localY), 0, 1e-12, tag + ' ' + axis + ' basis is orthogonal');
      near(new Vector3().crossVectors(localX, localY).dot(localZ), 1, 1e-12, tag + ' ' + axis + ' basis is right-handed');
      //The drawn half (midpoint = local +Y) must lean toward the eye, never away.
      const facing = localY.dot(eye);
      ok(facing >= -1e-9, tag + ' ' + axis + ' visible half faces the camera', 'localY·eye = ' + facing.toFixed(4));
      //And it must be the eye direction flattened into the ring plane, not some arbitrary pick.
      const flat = eye.clone().addScaledVector(world, -eye.dot(world));
      if (flat.lengthSq() > 1e-9) {
        near(localY.dot(flat.normalize()), 1, 1e-12, tag + ' ' + axis + ' visible half is the in-plane eye direction');
      } else {
        ok(true, tag + ' ' + axis + ' edge-on: falls back to a stable perpendicular (no NaN)');
      }
      ok(Number.isFinite(localX.x + localY.y + localZ.z), tag + ' ' + axis + ' basis is finite');
    }
  }
}

console.log('\n--- gizmo size stays in the paraxial region ---');
//Why 0.15: a circle this size projected off-centre through the editor's 14mm lens still reads
//as a circle. At 0.3 it did not, which is what "slid to the wrong position" actually was.
{
  const c = makeCamera([0, 500, 0]);
  G.B.director = { camera: c };
  let applied = null;
  G.B._objGizmo = { visible: true, position: new Vector3(0, 0, 0), scale: { setScalar(v) { applied = v; } } };
  G._tickGizmoScale();
  const halfHeight = 500 * Math.tan((80 * Math.PI / 180) / 2);
  const arcFrac = (applied * 6) / halfHeight;   //rotate arcs sit at radius 1.0 x arm
  ok(arcFrac < 0.22, 'rotate arc radius stays under 22% of the viewport half-height',
    'got ' + arcFrac.toFixed(3));
}

console.log('\n--- snap config + the held-Ctrl bypass ---');
//Snapping used to be ON at 1m by default with no working way out: the Snap popover's "Free"
//chip never committed, so every object drag was quantized to a metre. The default is now free,
//and a configured grid can be bypassed for one drag by holding Ctrl (session.noSnap).
{
  const tv = G.B.ui.toolValues;
  const restore = () => { G.B.snap = { step: 0, offset: 0 }; G.B.ui.toolValues = {}; };
  restore();

  ok(G._gzSnapCfg() === null, 'no grid configured = no snapping');
  ok(G._gzSnapCfg({}) === null, 'a session without noSnap does not invent a grid');

  //Global grid from the viewport Snap control.
  G.B.snap = { step: 5, offset: 0 };
  const g = G._gzSnapCfg();
  ok(g !== null, 'global snap step produces a config');
  near(g.g, 5, TOL, 'global grid size is the snap step');
  //A 5m grid turns a 12m drag from the origin into 10m.
  near(G._gzSnapDelta(0, 12, g), 10, TOL, 'world delta lands on the absolute lattice');
  near(G._gzSnapStep(12, g), 10, TOL, 'local delta rounds to whole grid steps');

  //THE bypass. Same grid, same drag — Ctrl held.
  ok(G._gzSnapCfg({ noSnap: true }) === null, 'held Ctrl defeats the global grid');
  near(G._gzSnapDelta(0, 12, G._gzSnapCfg({ noSnap: true })), 12, TOL,
    'bypassed drag keeps its exact 12m');

  //Grid offset shifts where things land, and the bypass ignores that too.
  G.B.snap = { step: 5, offset: 1 };
  near(G._gzSnapDelta(0, 12, G._gzSnapCfg()), 11, TOL, 'offset shifts the lattice to 1 + n·5');

  //The per-tool Grid option is a separate source, and Ctrl must beat it as well — otherwise
  //the bypass would work in the viewport but silently fail once a tool set its own grid.
  G.B.snap = { step: 0, offset: 0 };
  G.B.ui.toolValues = { snap: 'Grid', gridSize: 4, gridOffset: 0 };
  const t = G._gzSnapCfg();
  ok(t !== null && t.g === 4, 'per-tool Grid wins when the global snap is off', t && t.g);
  ok(G._gzSnapCfg({ noSnap: true }) === null, 'held Ctrl defeats the per-tool grid too');

  G.B.ui.toolValues = tv;
  restore();
}

done('check-drag-math');
