//check-frames.js — which AXES each handle is drawn on.
//
//This is the bug Dante caught by eye: the scale stalks pointed down the world axes while the
//stretch they applied acted on the object's LOCAL axes, so on a yawed object the arrow and the
//effect disagreed. The rule is dictated by where each field sits in the instance matrix
//M = T · R · S, and it is NOT the same rule for all three handle families:
//
//   SCALE   applied before rotation => always the object's full local frame. There is no
//           honest "World" option: a world-axis non-uniform scale of a rotated object is a
//           SHEAR, which T·R·S cannot represent.
//   ROTATE  Y is `rotationY`, a world yaw => always world. X/Z are `tiltX`/`tiltZ`, which
//           compose inside the object's align·yaw frame when tiltSpace is 'object'.
//   MOVE    dx/dy/dz are world deltas => either frame works; this one gets the Space option.
//
//A multi-selection has no single local frame, so everything falls back to world.
const { loadGizmo, Vector3, Quaternion, ok, near, done } = require('./common.js');

const G = loadGizmo();

//A selection yawed 90° about Y: the object's local +X points down world -Z. That makes an
//axis-confusion bug impossible to miss — world X and local X are perpendicular.
const yaw90 = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2);
function installProvider(opts) {
  G.SEL.objects = {
    kind: 'objects',
    frameQuat: (withoutTilt) => {
      if (!opts.frame) return null;
      G.SEL.objects._lastWithoutTilt = withoutTilt;
      return opts.frame;
    },
    tiltSpace: () => opts.tiltSpace || 'object'
  };
  G.B.ui.mode = 'objects';
  G.B.ui.toolValues = opts.toolValues || {};
}
const dirOf = (axis, kind) => G._gzAxisDir(axis, kind);

console.log('--- scale is ALWAYS the object frame ---');
{
  installProvider({ frame: yaw90, toolValues: {} });          //Space option left at World
  const x = dirOf('x', 'scale');
  //Yawed 90° about Y, the object's local +X is world -Z (three's right-handed Y rotation).
  near(x.x, 0, 1e-12, 'scale X is not world X');
  near(x.z, -1, 1e-12, 'scale X follows the object into world -Z');
  const y = dirOf('y', 'scale');
  near(y.y, 1, 1e-12, 'scale Y is unaffected by a pure yaw');
  //THE regression guard: even with Space explicitly World, scale stays local, because the
  //data model cannot express anything else.
  G.B.ui.toolValues = { space: 'World' };
  near(dirOf('x', 'scale').z, -1, 1e-12, 'Space=World does NOT make scale world (it cannot)');
  G.B.ui.toolValues = { space: 'Local' };
  near(dirOf('x', 'scale').z, -1, 1e-12, 'Space=Local agrees, since scale was already local');
}

console.log('\n--- move follows the Space option ---');
{
  installProvider({ frame: yaw90, toolValues: { space: 'World' } });
  const w = dirOf('x', 'move');
  near(w.x, 1, 1e-12, 'Space=World keeps the move arrow on world X');
  near(w.z, 0, 1e-12, 'Space=World has no Z component');

  G.B.ui.toolValues = { space: 'Local' };
  const l = dirOf('x', 'move');
  near(l.x, 0, 1e-12, 'Space=Local swings the move arrow off world X');
  near(l.z, -1, 1e-12, 'Space=Local puts it on the object axis');

  //Default (no option set) must be the old behaviour: world.
  G.B.ui.toolValues = {};
  near(dirOf('x', 'move').x, 1, 1e-12, 'the default is World, matching how this always behaved');
  ok(G._gzMoveIsLocal() === false, 'move is not local by default');
}

console.log('\n--- rotate arcs sit on the axis their FIELD turns about ---');
{
  installProvider({ frame: yaw90, tiltSpace: 'object', toolValues: { space: 'Local' } });
  //Y is rotationY, a WORLD yaw — no frame, whatever Space says.
  const ry = dirOf('y', 'rotate');
  near(ry.y, 1, 1e-12, 'the Y arc stays on world Y (rotationY is a world yaw)');
  ok(G._gzRotFrame('y') === null, 'no frame is applied to the Y arc at all');

  //X/Z are tiltX/tiltZ, which compose inside align·yaw when tiltSpace is 'object'.
  const rx = dirOf('x', 'rotate');
  near(rx.z, -1, 1e-12, 'the X arc follows the object when tiltSpace is object');
  ok(G.SEL.objects._lastWithoutTilt === true,
    'the tilt arc asks for align·yaw (withoutTilt), NOT the full frame — else the tilt tilts itself');

  //tiltSpace 'world' means the tilt is applied in world axes, so the arc must be too.
  installProvider({ frame: yaw90, tiltSpace: 'world', toolValues: { space: 'Local' } });
  near(dirOf('x', 'rotate').x, 1, 1e-12, 'tiltSpace world puts the X arc back on world X');
  ok(G._gzRotFrame('x') === null, 'no frame when the object declares world tilt');
}

console.log('\n--- a multi-selection has no local frame ---');
{
  //frameQuat returning null is how a provider says "no single frame" (that is what the objects
  //provider does for >1 selected). Every family must degrade to world, not throw.
  installProvider({ frame: null, toolValues: { space: 'Local' } });
  for (const kind of ['scale', 'move', 'rotate']) {
    const d = dirOf('x', kind);
    near(d.x, 1, 1e-12, kind + ' falls back to world X with no frame');
    ok(Number.isFinite(d.x + d.y + d.z), kind + ' produces a finite direction');
  }
}

console.log('\n--- a provider with no frame support at all ---');
{
  //sound/lighting/paths never define frameQuat; asking must not throw.
  G.SEL.objects = { kind: 'objects' };
  G.B.ui.toolValues = { space: 'Local' };
  ok(G._gzFrameQuat(false) === null, 'a provider without frameQuat reports no frame');
  near(dirOf('z', 'scale').z, 1, 1e-12, 'and every handle stays on world axes');
  ok(G._gzRotFrame('x') === null, 'rotate frame is null without a tiltSpace hook');
}

console.log('\n--- incremental snap (the local-space rule) ---');
{
  //Landing on the absolute world lattice is meaningless for an axis at an angle to it, but
  //moving in whole grid steps still is.
  const cfg = { g: 4, off: 0 };
  near(G._gzSnapStep(9, cfg), 8, 1e-12, '9m of local drag rounds to 8m (2 steps)');
  near(G._gzSnapStep(10.5, cfg), 12, 1e-12, '10.5m rounds up to 12m (3 steps)');
  near(G._gzSnapStep(-9, cfg), -8, 1e-12, 'negative distances round symmetrically');
  near(G._gzSnapStep(1, cfg), 0, 1e-12, 'under half a step stays put');
  near(G._gzSnapStep(7.3, null), 7.3, 1e-12, 'no snap config leaves the distance alone');
  //The offset is deliberately ignored: an offset lattice is an ABSOLUTE-position idea, and a
  //local-axis drag has no absolute position to land on.
  near(G._gzSnapStep(9, { g: 4, off: 1 }), 8, 1e-12, 'grid offset does not apply to step snapping');
}

done('check-frames');
