//check-per-axis-scale.js — the instance-record half of per-axis scale.
//
//Unlike the other two checks, this one does NOT extract from bridge.js: ObjectCompositor and
//ObjectLibrary are ordinary runtime sources, so it loads them the way the other suites do and
//exercises the real exports.
//
//The thing being protected here is BACKWARDS COMPATIBILITY. a-land is event-sourced: every
//placement and transform is an op in a log that replays on boot. Adding a scale axis to the
//instance record is only safe if an op recorded before per-axis existed still produces the
//byte-identical instance it always did — otherwise every saved world silently shifts the first
//time it is opened by a newer build.
const fs = require('fs');
const path = require('path');
const { ok, near, done } = require('./common.js');

const ROOT = path.resolve(__dirname, '../..');
const ALand = { runtime: { layers: {} } };
const sandbox = { ALand, window: {}, THREE: {} };
sandbox.window.ALand = ALand;
for (const f of ['src/js/runtime/objects/ObjectLibrary.js', 'src/js/runtime/layers/ObjectCompositor.js']) {
  const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
  new Function('ALand', 'window', 'THREE', src)(ALand, sandbox.window, sandbox.THREE);
}
const OC = ALand.runtime.layers.ObjectCompositor || (ALand.runtime.ObjectCompositor);
const OL = ALand.runtime.ObjectLibrary;
ok(!!OC && typeof OC.applyXform === 'function', 'ObjectCompositor.applyXform loaded');
ok(!!OL && typeof OL.scaleAxesOf === 'function', 'ObjectLibrary.scaleAxesOf loaded');

const base = () => ({ id: 'i1', assetId: 'a1', x: 100, z: 200, scale: 2, rotationY: 0, yMode: 'relative', yOffset: 0 });
//A payload shaped exactly like the ones the gizmo files.
const xf = (over) => Object.assign({ dx: 0, dz: 0, dy: 0, dAngle: 0, dScale: 1, pivotX: 100, pivotZ: 200, pivotY: 0 }, over);

console.log('--- backwards compatibility ---');
{
  //An op recorded before per-axis scale existed carries dScale only.
  const out = OC.applyXform(base(), xf({ dScale: 1.5 }));
  near(out.scale, 3, 1e-12, 'a uniform dScale still multiplies the scalar');
  ok(!('scaleXYZ' in out), 'a uniform-only op does NOT invent a scaleXYZ');
  const moved = OC.applyXform(base(), xf({ dx: 5, dz: -3 }));
  ok(!('scaleXYZ' in moved), 'a pure move does not invent a scaleXYZ');
  //And an instance that never had one keeps not having one through any legacy op.
  const spun = OC.applyXform(base(), xf({ dAngle: 0.7 }));
  ok(!('scaleXYZ' in spun), 'a pure rotate does not invent a scaleXYZ');
}

console.log('\n--- per-axis deltas ---');
{
  let out = OC.applyXform(base(), xf({ dScaleX: 2 }));
  ok(Array.isArray(out.scaleXYZ), 'dScaleX creates the multiplier');
  near(out.scaleXYZ[0], 2, 1e-12, 'X factor applied');
  near(out.scaleXYZ[1], 1, 1e-12, 'Y untouched');
  near(out.scaleXYZ[2], 1, 1e-12, 'Z untouched');
  near(out.scale, 2, 1e-12, 'the uniform scalar is NOT disturbed by a per-axis drag');

  //Per-axis deltas COMPOUND, the way repeated drags must.
  out = OC.applyXform(out, xf({ dScaleX: 3 }));
  near(out.scaleXYZ[0], 6, 1e-12, 'a second X drag multiplies onto the first');

  out = OC.applyXform(out, xf({ dScaleZ: 0.5 }));
  near(out.scaleXYZ[0], 6, 1e-12, 'a Z drag leaves X alone');
  near(out.scaleXYZ[2], 0.5, 1e-12, 'Z squashed');
}

console.log('\n--- uniform and per-axis compose ---');
{
  const stretched = OC.applyXform(base(), xf({ dScaleY: 4 }));
  const then = OC.applyXform(stretched, xf({ dScale: 2 }));
  near(then.scale, 4, 1e-12, 'uniform doubles the scalar');
  near(then.scaleXYZ[1], 4, 1e-12, 'and leaves the per-axis multiplier intact');
  //Effective size is the product — that is what every reader resolves through scaleAxesOf.
  const axes = OL.scaleAxesOf(then);
  near(axes[0], 4, 1e-12, 'effective X = scale x 1');
  near(axes[1], 16, 1e-12, 'effective Y = scale x 4');
  near(axes[2], 4, 1e-12, 'effective Z = scale x 1');
}

console.log('\n--- returning to uniform drops the field ---');
{
  //An object stretched and then un-stretched must serialize identically to one that never was,
  //or the op log grows a permanent [1,1,1] on everything anyone ever touched.
  let out = OC.applyXform(base(), xf({ dScaleX: 4 }));
  ok('scaleXYZ' in out, 'stretched instance carries the field');
  out = OC.applyXform(out, xf({ dScaleX: 0.25 }));
  ok(!('scaleXYZ' in out), 'un-stretching removes it again rather than leaving [1,1,1]');
}

console.log('\n--- scaleAxesOf ---');
{
  near(OL.scaleAxesOf({ scale: 3 })[0], 3, 1e-12, 'no multiplier => the uniform scalar');
  near(OL.scaleAxesOf({ scale: 3 })[1], 3, 1e-12, 'no multiplier => equal on every axis');
  near(OL.scaleAxesOf({})[0], 1, 1e-12, 'a bare instance defaults to 1');
  near(OL.scaleAxesOf(null)[0], 1, 1e-12, 'a null instance does not throw');
  //baseScale is the asset's import scale, which the instancer folds in.
  near(OL.scaleAxesOf({ scale: 2 }, 5)[0], 10, 1e-12, 'baseScale multiplies through');
  const a = OL.scaleAxesOf({ scale: 2, scaleXYZ: [1, 3, 0.5] }, 5);
  near(a[0], 10, 1e-12, 'per-axis X with baseScale');
  near(a[1], 30, 1e-12, 'per-axis Y with baseScale');
  near(a[2], 5, 1e-12, 'per-axis Z with baseScale');
}

console.log('\n--- per-axis stretch does not move the object ---');
{
  //Anisotropic scale is always in-place: spreading positions about the pivot by a per-axis
  //factor would need the offsets rotated into the scale frame, and "Group" never meant that.
  const inst = Object.assign(base(), { x: 130, z: 240 });
  const out = OC.applyXform(inst, xf({ dScaleX: 3, dScaleZ: 0.2 }));
  near(out.x, 130, 1e-12, 'x is unchanged by a per-axis stretch');
  near(out.z, 240, 1e-12, 'z is unchanged by a per-axis stretch');
}

done('check-per-axis-scale');
