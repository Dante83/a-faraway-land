//check-route-shadows — a route's meshes are wired into the SUN, both ways round.
//
//THE BUG THIS PINS: tree shadows fell on the terrain and then stopped dead at the edge of a
//road, as if the road were lit by a different sun. It was, in a sense — a-land's sun shadow is
//NOT three's directional shadow map. It is two custom terms, and a mesh has to opt into each
//one by a different mechanism entirely:
//
//   RECEIVE  ObjectMaterial.adopt(material) — injects the EVSM cascade lookup and the baked
//            horizon lookup via onBeforeCompile. `mesh.receiveShadow = true` does NOTHING for
//            the sun; it only ever covered the placed point/spot lights.
//   CAST     the mesh must be handed to TerrainSunCSM through the director's casterProvider.
//            `mesh.castShadow = true` does NOTHING for the sun either.
//
//RouteMeshBuilder set both of those inert flags and adopted only its KIT materials, so the
//texture strip received nothing (the reported bug) and the kit pieces — a bridge deck, a
//railing — cast nothing. Both flags looked right in the source the whole time, which is why
//these are asserted against the real sync() and the real casters(), not against the flags.
//
//The strip's NON-casting is asserted too, and is deliberate: it rides 2 cm over the bed it is
//carved into, so rasterizing it into the cascades buys nothing and invites acne against the
//terrain directly under it.
const C = require('./common.js');
const fs = require('fs');
const path = require('path');

//RouteMeshBuilder is not in the shared object harness (it pulls in PathSolve and a lot more
//THREE than the others need), so load it over the same stub — as check-route-groups does — plus
//the little that sync() needs on top: a geometry that can compute normals and a PathSolve that
//can hand back a frame.
const ALand = C.loadRuntime();
const THREE = C.THREE;
THREE.BufferGeometry.prototype.computeVertexNormals = function(){ this._normalsComputed = true; };
THREE.BufferGeometry.prototype.dispose = function(){ this._disposed = true; };

//sync() guards on `window.THREE` (it runs in the editor, where a missing THREE means the page
//is still booting). Node has no window, so give it one pointing at the same stub.
global.window = global.window || {};
global.window.THREE = THREE;

ALand.runtime.terrain = ALand.runtime.terrain || {};
//A dead-straight route down +Z at y = 0. sync() only ever asks for frames and a length.
ALand.runtime.terrain.PathSolve = {
  frameAt: function(solve, at){ return { x: 0, y: 0, z: at, rightX: 1, rightZ: 0 }; },
  //sync() also asks the solve for its end fade and its tiling. Both are genuinely optional
  //behaviours (an unfaded route, a material's own tiling), so a stub that answers "none" is the
  //faithful one — and without them this whole file threw on load, which is a failing test that
  //says nothing about route shadows.
  endFade: function(){ return null; },
  tilingFor: function(solve, tilingM){ return tilingM; },
  //The bed sampler asks where the route is airborne (the ONE bridge mask). No decks here, so
  //every metre is on the earth.
  bridgeWeight: function(){ return function(){ return 1; }; },
  //…and, with no live ground (a build), how far the finished surface sits off the bed: flush.
  surfaceOffsetAt: function(){ return function(){ return 0; }; },
  //An unfaded route never dives its ends into the ground.
  endDiveAt: function(){ return function(){ return 0; }; }
};
const SOLVE = { length: 40, spans: [] };

new Function('ALand', 'THREE',
  fs.readFileSync(path.resolve(C.ROOT, 'src/js/runtime/objects/RouteMeshBuilder.js'), 'utf8')
)(ALand, THREE);
const RMB = ALand.runtime.RouteMeshBuilder;

//Spy on the real adopt(). We are testing the WIRING — that the strip material reaches the
//pipeline at all — not what adopt does once it has it (ObjectMaterial's own checks cover that,
//and it needs a real WebGL compile to observe anyway).
const adopted = [];
const realAdopt = ALand.runtime.ObjectMaterial.adopt;
ALand.runtime.ObjectMaterial.adopt = function(m, ext){ adopted.push({ mat: m, ext: ext }); return m; };

function director(){
  return {
    parentObject3D: new THREE.Group(),
    materialExtensions: { TAG: 'ext-registry' },
    _sunInvalidated: 0,
    invalidateSunShadows: function(){ this._sunInvalidated++; }
  };
}
function stripMaterial(){ return { NAME: 'cobbles', _tilingM: 4, _dispM: 0.2 }; }

//--- 1. THE REPORTED BUG: the road strip is adopted, so it receives the sun ---------------------
{
  const d = director();
  const surface = stripMaterial();
  RMB.sync(d, [{ pathId: 'p1', solve: SOLVE, params: { widthM: 6 }, surface: surface }], {});

  C.check(adopted.some(a => a.mat === surface),
    'THE BUG: the road strip material is adopted, so the strip receives the sun\'s shadow');
  C.check(adopted.filter(a => a.mat === surface)[0].ext === d.materialExtensions,
    '…and it is adopted against the director\'s extension registry, like every other adopted material');

  const strips = d._routeMeshGroup.children.filter(m => m.userData.routeSurface === 'strip');
  C.check(strips.length === 1, 'the route built exactly one strip mesh');
  C.check(strips[0].material === surface, '…wearing the adopted material, not a copy of it');
  C.check(strips[0].receiveShadow === true,
    'receiveShadow stays set — it is what the PLACED point/spot lights still use');
  C.check(!strips[0].castShadow,
    'the strip deliberately does NOT cast: it hugs the bed it is carved into, so cascades would only give it acne');
}

//--- 2. adoption is not repeated per rebuild ----------------------------------------------------
//The bridge caches one strip material per library material, and sync() runs on every route,
//ground and object recompute. adopt() is idempotent, but calling it from a hot path only stays
//free because the material is the SAME object each time — pin that it is passed through, not
//rebuilt per sync.
{
  const d = director();
  const surface = stripMaterial();
  const route = { pathId: 'p1', solve: SOLVE, params: { widthM: 6 }, surface: surface };
  adopted.length = 0;
  RMB.sync(d, [route], {});
  RMB.sync(d, [route], {});
  C.check(adopted.length === 2 && adopted[0].mat === adopted[1].mat,
    'a rebuild re-offers the SAME material object, so adopt\'s idempotence latch actually catches');
  C.check(d._routeMeshGroup.children.length === 1,
    'and the rebuild replaced the old strip rather than stacking a second one on top of it');
}

//--- 3. THE OTHER HALF: which route meshes cast into the cascades -------------------------------
//casters() is what the director's casterProvider folds in beside the object instancer's meshes.
//Before this existed, route geometry cast nothing at all.
{
  const d = director();
  RMB.sync(d, [{ pathId: 'p1', solve: SOLVE, params: { widthM: 6 }, surface: stripMaterial() }], {});

  //Stand in for the bent kit pieces sync() builds from a real asset (a deck, a railing): same
  //group, same flag, and the flag is the whole contract.
  const kit = new THREE.Mesh(new THREE.BufferGeometry(), { NAME: 'railing' });
  kit.castShadow = true;
  kit.userData = { pathId: 'p1', routeSurface: 'kit' };
  d._routeMeshGroup.add(kit);

  const casters = RMB.casters(d);
  C.check(casters.length === 1 && casters[0] === kit,
    'a route kit piece IS offered to the cascades — before this it cast nothing, `castShadow` being inert for the sun');
  C.check(!casters.some(m => m.userData.routeSurface === 'strip'),
    '…and the ground-hugging strip is not, which is what leaving castShadow off buys');
}

//--- 4. casters() is safe before anything is built ----------------------------------------------
//casterProvider runs on every invalidation, including ones that fire before a route ever exists.
{
  C.check(RMB.casters({}).length === 0, 'a director with no route group yields no casters, not a throw');
  C.check(RMB.casters(null).length === 0, '…and neither does no director at all');
}

//--- 5. the cascades are told the caster set changed --------------------------------------------
//A new caster that nobody re-rasterizes is the same as no caster. sync() has to invalidate.
{
  const d = director();
  RMB.sync(d, [{ pathId: 'p1', solve: SOLVE, params: { widthM: 6 }, surface: stripMaterial() }], {});
  C.check(d._sunInvalidated === 1, 'building routes invalidates the sun cascades, so the new casters are rasterized');
}

ALand.runtime.ObjectMaterial.adopt = realAdopt;
C.finish();
