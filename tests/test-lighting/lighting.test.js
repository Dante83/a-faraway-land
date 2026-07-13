//Lighting authoring-spine checks (Node, no DOM/THREE — core/lights.js is pure ES5).
//
//Covers the vertical slice landed on add-lighting-systems:
//  1. normalizeLight: canonical record, idempotence, and a serializeLayer→Layer revive
//     round-trip (lights persist through layers.json like objects/emitters)
//  2. kelvinToRGB anchors + resolveColor (kelvin × tint)
//  3. photometry round-trips (cd↔lumens point/spot, nits→cd area preview)
//  4. ObjectCompositor fold of light ops: place / dAngle-turns-spot-yaw / erase / dy-lift
//  5. pickActiveLights: caps, nearest-wins, range-aware scoring, shadow subset, hysteresis
//
//Run: node tests/test-lighting/lighting.test.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');

const ALand = {};
[
  'src/js/core/lights.js',
  'src/js/runtime/layers/Operation.js',
  'src/js/runtime/layers/OpLog.js',
  'src/js/runtime/layers/LayerMask.js',
  'src/js/runtime/layers/Layer.js',
  'src/js/runtime/layers/ObjectCompositor.js'
].forEach(f => new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand));

const LIGHTS = ALand.core.lights;
const L = ALand.runtime.layers;

let pass = 0, fail = 0;
function ok(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }
function eq(a, b, msg){ ok(JSON.stringify(a) === JSON.stringify(b), msg + ' (got ' + JSON.stringify(a) + ')'); }
function near(a, b, tol, msg){ ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', want ' + b + '±' + tol + ')'); }

//--- 1: normalizeLight ---------------------------------------------------------
{
  const n = LIGHTS.normalizeLight({ id: 'l1', x: 10, z: -5 });
  eq(n.lightKind, 'rt', 'default lightKind rt');
  eq(n.kind, 'point', 'default kind point');
  eq(n.yMode, 'relative', 'default yMode relative');
  eq(n.yOffset, 3, 'default yOffset 3 (lights float off the ground)');
  eq(n.intensity, 100, 'default intensity 100 cd');
  eq(n.temperature, 5200, 'default temperature 5200K');
  eq(n.tint, '#ffffff', 'default tint white');
  eq(n.range, 40, 'default range 40m');
  eq(n.spot.angleDeg, 45, 'default spot angle 45°');
  eq(n.spot.penumbra, 0.3, 'default penumbra 0.3');
  eq(n.spot.cookieId, null, 'default cookie null');
  eq(n.castShadow, false, 'default castShadow off');
  eq(n.shadowPreset, 'med', 'default shadow preset med');
  eq(n.static, true, 'default static (feeds the GI bake)');
  eq(n.bounce, 1, 'default bounce 1 (physical)');
  eq(n.attach, null, 'default attach null');
  near(n.aimPitch, -1.0, 1e-9, 'default aimPitch -1 rad (downish)');
  ok(!('decay' in n) || n.decay === undefined, 'decay is NOT stored (always 2, physical)');

  //Clamps.
  const c = LIGHTS.normalizeLight({ intensity: -5, temperature: 50000, spot: { angleDeg: 400, penumbra: 9 }, range: -3 });
  eq(c.intensity, 0, 'negative intensity clamps to 0');
  eq(c.temperature, 20000, 'temperature clamps to 20000K');
  eq(c.spot.angleDeg, 90, 'spot angle clamps to 90°');
  eq(c.spot.penumbra, 1, 'penumbra clamps to 1');
  eq(c.range, 0, 'negative range clamps to 0 (0 = unbounded)');

  //temperature:null = plain-colour mode survives (only undefined gets the default).
  eq(LIGHTS.normalizeLight({ temperature: null }).temperature, null, 'temperature:null (plain colour) survives');

  //GI kind.
  const g = LIGHTS.normalizeLight({ lightKind: 'gi', gi: { shape: 'mesh', assetId: 'tree-1' } });
  eq(g.lightKind, 'gi', 'gi lightKind kept');
  eq(g.gi.shape, 'mesh', 'gi mesh shape kept');
  eq(g.gi.assetId, 'tree-1', 'gi tagged asset kept');
  eq(g.gi.emissive, '#ffffff', 'gi default emissive white');
  eq(g.gi.emissiveIntensity, 100, 'gi default emissive intensity 100 nits');
  eq(LIGHTS.normalizeLight({ lightKind: 'gi' }).gi.shape, 'sphere', 'gi default shape sphere');

  //Idempotence: normalize(normalize(x)) === normalize(x).
  const once = LIGHTS.normalizeLight({ id: 'i', kind: 'spot', x: 1, z: 2, intensity: 800, spot: { angleDeg: 30 } });
  const twice = LIGHTS.normalizeLight(JSON.parse(JSON.stringify(once)));
  eq(twice, JSON.parse(JSON.stringify(once)), 'normalizeLight is idempotent');

  //Unknown fields ride along (additive schema).
  eq(LIGHTS.normalizeLight({ futureField: 'x' }).futureField, 'x', 'unknown fields survive normalize');
}

//--- 1b: serializeLayer → Layer revive round-trip -------------------------------
{
  const inst = LIGHTS.normalizeLight({ id: 'light-1-1', kind: 'spot', x: 100, z: 200,
    intensity: 800, temperature: 4000, range: 60, castShadow: true, shadowPreset: 'high',
    spot: { angleDeg: 30, penumbra: 0.5, cookieId: 'cookie-1-1' } });
  const layer = L.Layer({ kind: 'lighting', chunk: 'lighting', name: 'Lights' });
  layer.opLog.ops.push(L.Operation({ layerId: layer.id, kind: 'place', toolId: 'rtLight',
    payload: { instances: [inst] } }));
  const revived = L.Layer(JSON.parse(JSON.stringify(L.serializeLayer(layer))));
  eq(revived.kind, 'lighting', 'revived layer kind');
  ok(!!revived.lighting, 'revived layer has the lighting placement payload');
  const folded = L.ObjectCompositor.fold(revived).map(i => LIGHTS.normalizeLight(i));
  eq(folded.length, 1, 'revived fold yields the light');
  eq(folded[0].intensity, 800, 'intensity survives the round-trip');
  eq(folded[0].spot.cookieId, 'cookie-1-1', 'cookie reference survives the round-trip');
  eq(folded[0].shadowPreset, 'high', 'shadow preset survives the round-trip');
}

//--- 2: kelvinToRGB anchors + resolveColor --------------------------------------
{
  const white = LIGHTS.kelvinToRGB(6600);
  near(white[0], 1, 0.03, '6600K red ≈ 1');
  near(white[1], 1, 0.03, '6600K green ≈ 1');
  near(white[2], 1, 0.03, '6600K blue ≈ 1');

  const warm = LIGHTS.kelvinToRGB(2000);
  ok(warm[0] > warm[1] && warm[1] > warm[2], '2000K is red > green > blue (candle-warm)');
  ok(warm[2] < 0.3, '2000K has little blue');

  const cool = LIGHTS.kelvinToRGB(10000);
  ok(cool[2] > cool[0], '10000K is blue-heavy');
  eq(cool[2], 1, '10000K blue saturates at 1');

  //Monotonic warm→cool: red falls, blue rises.
  const a = LIGHTS.kelvinToRGB(3000), b = LIGHTS.kelvinToRGB(7000);
  ok(a[0] >= b[0] && a[2] <= b[2], 'red falls / blue rises with temperature');

  //resolveColor = kelvin × tint; temperature null → plain tint.
  const tinted = LIGHTS.resolveColor({ temperature: 6600, tint: '#ff0000' });
  near(tinted[1], 0, 0.05, 'red tint kills green');
  near(tinted[2], 0, 0.05, 'red tint kills blue');
  eq(LIGHTS.resolveColor({ temperature: null, tint: '#00ff00' }), [0, 1, 0], 'temperature null → plain tint');
}

//--- 3: photometry round-trips ---------------------------------------------------
{
  near(LIGHTS.cdToLumensPoint(1), 4 * Math.PI, 1e-9, '1 cd isotropic = 4π lm');
  near(LIGHTS.lumensToCdPoint(LIGHTS.cdToLumensPoint(123)), 123, 1e-9, 'point cd→lm→cd round-trips');
  near(LIGHTS.lumensToCdSpot(LIGHTS.cdToLumensSpot(500, 30), 30), 500, 1e-9, 'spot cd→lm→cd round-trips');
  //A narrower cone concentrates the same lumens into more candela.
  ok(LIGHTS.lumensToCdSpot(1000, 20) > LIGHTS.lumensToCdSpot(1000, 60), 'narrow cone → more cd per lm');
  //Area preview: π·nits·area lm spread over 4π sr.
  near(LIGHTS.nitsToCdApprox(100, 2), (100 * Math.PI * 2) / (4 * Math.PI), 1e-9, 'nits→cd panel approximation');
  eq(LIGHTS.nitsToCdApprox(100, 0), 0, 'zero-area panel → 0 cd');
}

//--- 4: light ops fold through ObjectCompositor ---------------------------------
{
  const mk = (id, x, z, extra) => LIGHTS.normalizeLight(Object.assign({ id, x, z }, extra));
  const layer = {
    kind: 'lighting',
    lighting: { instances: [] },
    opLog: { ops: [
      { kind: 'place', payload: { instances: [
        mk('lp', 0, 0),
        mk('ls', 10, 0, { kind: 'spot', rotationY: 0 }),
        mk('lg', -10, 0, { lightKind: 'gi' })
      ] } },
      //Rotate the spot 90° about itself: dAngle turns rotationY = the spot's yaw.
      { kind: 'xform', payload: { ids: ['ls'], dx: 0, dz: 0, dAngle: Math.PI / 2, pivotX: 10, pivotZ: 0 } },
      //Lift the point light 5m: dy → yOffset (relative yMode).
      { kind: 'xform', payload: { ids: ['lp'], dx: 0, dz: 0, dy: 5, pivotX: 0, pivotZ: 0 } },
      //Erase the GI marker.
      { kind: 'erase', payload: { removedIds: ['lg'] } }
    ] }
  };
  const out = L.ObjectCompositor.fold(layer);
  eq(out.length, 2, 'fold: 3 placed − 1 erased = 2');
  const byId = {}; out.forEach(i => byId[i.id] = i);
  ok(!byId.lg, 'erased GI marker is gone');
  near(byId.ls.rotationY, Math.PI / 2, 1e-9, 'dAngle turned the spot yaw (aim rides the rotate tool)');
  near(byId.ls.x, 10, 1e-9, 'self-pivot rotate leaves position alone');
  eq(byId.lp.yOffset, 3 + 5, 'dy lifted yOffset (3 default + 5)');
  //aimDir agrees: yaw π/2, pitch −1 rad → mostly +X, downward.
  const d = LIGHTS.aimDir(byId.ls);
  ok(d[0] > 0.5 && d[1] < 0 && Math.abs(d[2]) < 1e-9, 'aimDir: yaw π/2 → +X, pitch<0 → down');
  near(d[0] * d[0] + d[1] * d[1] + d[2] * d[2], 1, 1e-9, 'aimDir is unit length');
}

//--- 5: pickActiveLights budget ---------------------------------------------------
{
  const cam = { x: 0, y: 0, z: 0 };
  const mkl = (id, x, kind, extra) => Object.assign({ id, kind: kind || 'point', x, y: 0, z: 0, range: 20, castShadow: false }, extra);

  //Caps: 10 points, cap 3 → the 3 nearest win.
  const pts = []; for(let i = 1; i <= 10; i++) pts.push(mkl('p' + i, i * 10, 'point'));
  const r1 = LIGHTS.pickActiveLights(pts, cam, { maxPoint: 3, maxSpot: 4, maxShadows: 2 });
  eq(Object.keys(r1.visibleIds).sort(), ['p1', 'p2', 'p3'], 'point cap keeps the 3 nearest');

  //Spots budget separately from points.
  const mix = [mkl('p1', 5), mkl('p2', 6), mkl('s1', 7, 'spot'), mkl('s2', 8, 'spot'), mkl('s3', 9, 'spot')];
  const r2 = LIGHTS.pickActiveLights(mix, cam, { maxPoint: 2, maxSpot: 2, maxShadows: 2 });
  ok(r2.visibleIds.p1 && r2.visibleIds.p2 && r2.visibleIds.s1 && r2.visibleIds.s2 && !r2.visibleIds.s3,
     'per-kind caps: 2 points + 2 spots, third spot dropped');

  //Range-aware: a far light whose range REACHES the camera beats a nearer one whose doesn't.
  const rr = LIGHTS.pickActiveLights(
    [mkl('reach', 50, 'point', { range: 100 }), mkl('short', 30, 'point', { range: 5 })],
    cam, { maxPoint: 1, maxSpot: 0, maxShadows: 0 });
  ok(rr.visibleIds.reach && !rr.visibleIds.short, 'a light lighting the ground you stand on wins over a nearer dark one');

  //Shadow subset: only castShadow lights, capped, nearest-first.
  const sh = [mkl('a', 5, 'point', { castShadow: true }), mkl('b', 10, 'point', { castShadow: true }),
              mkl('c', 15, 'point', { castShadow: true }), mkl('d', 20, 'point')];
  const r3 = LIGHTS.pickActiveLights(sh, cam, { maxPoint: 8, maxSpot: 4, maxShadows: 2 });
  eq(Object.keys(r3.shadowIds).sort(), ['a', 'b'], 'shadow cap keeps the 2 nearest casters');
  ok(r3.visibleIds.d && !r3.shadowIds.d, 'non-caster is visible but never in the shadow set');

  //Hysteresis: an incumbent keeps its slot against a marginally-closer newcomer…
  const inc = LIGHTS.pickActiveLights([mkl('old', 100, 'point', { range: 0 })], cam, { maxPoint: 1, maxSpot: 0, maxShadows: 0 });
  const r4 = LIGHTS.pickActiveLights(
    [mkl('old', 100, 'point', { range: 0 }), mkl('new', 95, 'point', { range: 0 })],
    cam, { maxPoint: 1, maxSpot: 0, maxShadows: 0 }, inc);
  ok(r4.visibleIds.old && !r4.visibleIds['new'], 'hysteresis: 5% closer does not evict the incumbent');
  //…but a decisively-closer one does.
  const r5 = LIGHTS.pickActiveLights(
    [mkl('old', 100, 'point', { range: 0 }), mkl('new', 50, 'point', { range: 0 })],
    cam, { maxPoint: 1, maxSpot: 0, maxShadows: 0 }, inc);
  ok(r5.visibleIds['new'] && !r5.visibleIds.old, 'a decisively closer light does evict');
}

//--- 6: panelBasis — the ONE orientation contract -------------------------------
//The gizmo outline and the real THREE.RectAreaLight are both built from this, so a
//regression here means a panel that emits somewhere other than where it's drawn.
{
  const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
  const len = (a) => Math.sqrt(dot(a, a));

  //A panel aimed straight down (the default for a freshly placed area light on flat ground).
  const down = LIGHTS.panelBasis({ rotationY: 0, aimPitch: -Math.PI / 2 + 0.01, roll: 0 });
  near(len(down.right), 1, 1e-9, 'panelBasis right is unit length');
  near(len(down.up), 1, 1e-9, 'panelBasis up is unit length');
  near(len(down.fwd), 1, 1e-9, 'panelBasis fwd is unit length');
  near(dot(down.right, down.up), 0, 1e-9, 'panelBasis right ⟂ up');
  near(dot(down.right, down.fwd), 0, 1e-9, 'panelBasis right ⟂ fwd');
  near(dot(down.up, down.fwd), 0, 1e-9, 'panelBasis up ⟂ fwd');
  ok(down.fwd[1] < -0.99, 'aimPitch −90° points the panel at the ground');

  //Orthonormality has to survive the near-vertical case (the up-reference flips there).
  const steep = LIGHTS.panelBasis({ rotationY: 1.1, aimPitch: -1.56, roll: 0.7 });
  near(dot(steep.right, steep.up), 0, 1e-9, 'near-vertical aim keeps an orthogonal basis');
  near(len(steep.right), 1, 1e-9, 'near-vertical aim keeps a unit basis');

  //Roll spins right/up about fwd WITHOUT moving fwd — that's what makes it the third axis.
  const r0 = LIGHTS.panelBasis({ rotationY: 0.4, aimPitch: -0.3, roll: 0 });
  const r90 = LIGHTS.panelBasis({ rotationY: 0.4, aimPitch: -0.3, roll: Math.PI / 2 });
  near(dot(r0.fwd, r90.fwd), 1, 1e-9, 'roll leaves the aim direction untouched');
  near(dot(r0.right, r90.right), 0, 1e-9, 'roll 90° turns right onto up');
  near(dot(r0.right, r90.up), -1, 1e-9, 'roll 90° is a rotation about fwd, not a reflection');

  //Yaw 0 faces +Z (same convention aimDir documents).
  const flat = LIGHTS.panelBasis({ rotationY: 0, aimPitch: 0, roll: 0 });
  near(flat.fwd[2], 1, 1e-9, 'yaw 0 / pitch 0 faces +Z');

  //panelQuat — the basis as THREE actually consumes it. This is the test that was missing:
  //§6 proved panelBasis was a proper rotation and stopped there, while LightInstancer built
  //the light from columns [right, up, -fwd] (det = -1, a reflection) and lit the wrong wall.
  //Everything below is what a RectAreaLight really does with the quaternion.
  const qrot = (q, v) => {                        //v' = q · v · q⁻¹ (Rodrigues form)
    const [x, y, z, w] = q;
    const ix =  w*v[0] + y*v[2] - z*v[1];
    const iy =  w*v[1] + z*v[0] - x*v[2];
    const iz =  w*v[2] + x*v[1] - y*v[0];
    const iw = -x*v[0] - y*v[1] - z*v[2];
    return [ix*w + iw*-x + iy*-z - iz*-y,
            iy*w + iw*-y + iz*-x - ix*-z,
            iz*w + iw*-z + ix*-y - iy*-x];
  };

  //THE contract: RectAreaLight emits along its LOCAL -Z, so local -Z must land on aimDir.
  //Swept over yaw/pitch/roll — the old code happened to be plausible at some angles and
  //exactly backwards at others, so one sample would not have caught it.
  for(const inst of [
    { rotationY: 0,    aimPitch: 0,    roll: 0    },   //the crispest case: emitted at -fwd
    { rotationY: Math.PI / 2, aimPitch: 0, roll: 0 },  //…and at an unrelated axis here
    { rotationY: 0,    aimPitch: -1.0, roll: 0    },   //a freshly placed light's default
    { rotationY: 2.0,  aimPitch: -0.3, roll: 0.6  },
    { rotationY: -1.3, aimPitch:  0.8, roll: -2.1 },
    { rotationY: 3.0,  aimPitch: -1.56, roll: 0.4 }    //near-vertical: the up-ref flips
  ]){
    const q = LIGHTS.panelQuat(inst);
    const b = LIGHTS.panelBasis(inst);
    near(Math.sqrt(q[0]*q[0] + q[1]*q[1] + q[2]*q[2] + q[3]*q[3]), 1, 1e-9,
         'panelQuat is a unit quaternion');
    const emit = qrot(q, [0, 0, -1]);
    near(dot(emit, b.fwd), 1, 1e-9, 'panelQuat: the panel EMITS along aimDir (local -Z = fwd)');
    //And the panel spans the basis it's drawn with: local X/Y stay in the quad's plane, so
    //the width/height the gizmo outlines are the width/height that light.
    const lx = qrot(q, [1, 0, 0]), ly = qrot(q, [0, 1, 0]);
    near(dot(lx, b.fwd), 0, 1e-9, 'panelQuat: local X lies in the panel plane');
    near(dot(ly, b.up), 1, 1e-9, 'panelQuat: local Y is the panel up (roll reads as drawn)');
  }
}

//--- 7: applyXform dPitch/dRoll — the Rotate tool's other two axes ---------------
{
  const lit = LIGHTS.normalizeLight({ id: 'p1', x: 0, z: 0, kind: 'area', aimPitch: -0.2, roll: 0.1 });

  const pitched = L.ObjectCompositor.applyXform(lit, { ids: ['p1'], dPitch: 0.5 });
  near(pitched.aimPitch, 0.3, 1e-9, 'dPitch adds to aimPitch');
  near(pitched.roll, 0.1, 1e-9, 'dPitch leaves roll alone');
  near(pitched.x, 0, 1e-9, 'dPitch does not move the light');

  const rolled = L.ObjectCompositor.applyXform(lit, { ids: ['p1'], dRoll: -0.4 });
  near(rolled.roll, -0.3, 1e-9, 'dRoll adds to roll');
  near(rolled.aimPitch, -0.2, 1e-9, 'dRoll leaves the aim alone');

  //aimPitch must never reach ±90°, where yaw goes degenerate and the panel loses its heading.
  const over = L.ObjectCompositor.applyXform(lit, { ids: ['p1'], dPitch: 99 });
  ok(over.aimPitch < Math.PI / 2 && over.aimPitch > Math.PI / 2 - 0.02, 'dPitch clamps shy of +90°');
  const under = L.ObjectCompositor.applyXform(lit, { ids: ['p1'], dPitch: -99 });
  ok(under.aimPitch > -Math.PI / 2 && under.aimPitch < -Math.PI / 2 + 0.02, 'dPitch clamps shy of −90°');

  //An object carries no dPitch/dRoll, so the ordinary object path must be untouched.
  const obj = { id: 'o1', x: 3, z: 4, rotationY: 0.2, tiltX: 0, tiltZ: 0, scale: 1, yMode: 'relative' };
  const spun = L.ObjectCompositor.applyXform(obj, { ids: ['o1'], dAngle: 0.5, pivotX: 0, pivotZ: 0 });
  ok(spun.aimPitch === undefined && spun.roll === undefined, 'objects gain no light fields from a plain rotate');
  near(spun.rotationY, 0.7, 1e-9, 'object yaw still turns with dAngle');
}

console.log('\nlighting.test.js: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
