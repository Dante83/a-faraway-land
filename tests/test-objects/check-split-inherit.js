//check-split-inherit — what a split child inherits from its parent.
//
//THE INVARIANT: splitting is a geometry operation, not a reset. Everything you configured on the
//parent — above all its real-world SCALE — carries to each piece, and only the settings that were
//genuinely about the whole object are dropped.
//
//The bug this guards: the inheritance used to be an allow-list of named fields, so every property
//added afterwards was silently lost. "Blocks light", "Walk on it", surface type, albedo tint and
//alphaTest were all being dropped that way, and ground contact + ground shaping would have joined
//them. An opt-out list fails safe — a new setting propagates unless someone says it shouldn't.
//
//(The OTHER half of the reported symptom was in the modal, not here: Split ran without committing
//the inspector's draft, so it read the last SAVED config and children inherited the pre-edit
//scale. That one is a UI wiring fix, not something this file can reach.)
const C = require('./common.js');
const ALand = C.loadRuntime();
const OL = ALand.runtime.ObjectLibrary;

//A parent configured the way someone actually would: sized to a real tree, marked as foliage,
//given ground contact, with a hand-made collision hull and its own LOD meshes.
const parent = {
  collider: 'mesh', colliderMesh: 'trees_hull.glb', colliderTris: 812,
  pivot: 'center', upAxis: 'z', wind: true,
  scale: 0.37, refType: 'tree', refSize: 9,
  occlusion: 'foliage', walkable: 'none',
  surfaceType: 'wood', albedoColor: '#5a7d3a', alphaTest: 0.4,
  conform: true, conformBlendM: 0.25, sinkM: 0.02,
  shape: 'mound', shapeRadiusM: 4, shapeHeightM: 0.5, shapeInnerM: 0,
  lodMode: 'custom', useLOD: true,
  customLods: [{ name: 'trees_LOD1.glb', tris: 400, screen: 45, file: 'obj-1-lod1.glb' }],
  _autoCutoutDone: true
};
const child = OL.splitChildConfig(parent);

//--- 1. THE ONE THAT BIT: scale carries -------------------------------------------------------
//A child's geometry is carved out in the PARENT's unit space, so the parent's scale is exactly
//what gives it the same world size it had inside the whole. Lose this and every piece springs
//back to its raw import size and has to be resized by hand, one at a time.
C.check(child.scale === 0.37, 'the real-world scale carries to the child');
C.check(child.refType === 'tree' && child.refSize === 9, 'the scale reference carries with it');

//--- 2. everything else the inspector sets ------------------------------------------------------
C.check(child.occlusion === 'foliage', "'Blocks light' carries (was silently dropped)");
C.check(child.walkable === 'none', "'Walk on it' carries (was silently dropped)");
C.check(child.surfaceType === 'wood', 'surface type carries');
C.check(child.albedoColor === '#5a7d3a', 'albedo tint carries');
C.check(child.alphaTest === 0.4, 'alphaTest carries — a split foliage card must stay a cutout');
C.check(child.pivot === 'center' && child.upAxis === 'z' && child.wind === true,
        'pivot / up-axis / wind carry');
C.check(child.conform === true && child.conformBlendM === 0.25 && child.sinkM === 0.02,
        'ground contact carries');
C.check(child.shape === 'mound' && child.shapeRadiusM === 4 && child.shapeHeightM === 0.5,
        'ground shaping carries');

//--- 3. …and NEW settings carry without anyone remembering to add them ---------------------------
//This is the actual guard. If inheritance ever goes back to an allow-list, this fails.
const withFuture = OL.splitChildConfig({ scale: 1, someSettingAddedLater: 42 });
C.check(withFuture.someSettingAddedLater === 42,
        'a config field nobody has written yet still propagates (opt-out, not allow-list)');

//--- 4. what is genuinely about the WHOLE object is dropped ---------------------------------------
//A hull authored around the whole tree cluster is not a hull for one tree.
C.check(child.colliderMesh === undefined && child.colliderTris === undefined,
        "the parent's collision hull is not inherited");
C.check(child.collider === 'box',
        "…and collider falls back to 'box' rather than leaving 'mesh' with no mesh");
//The parent's reduced meshes are reductions of the WHOLE — a child pointing at them would draw
//every sibling the moment it dropped a level.
C.check(child.customLods === undefined, "the parent's LOD meshes are not inherited");
C.check(child.lodMode === 'none' && child.useLOD === false,
        '…and the LOD policy resets rather than pointing at levels that are gone');
//The child's materials are its own now; re-running the cheap canvas check is the honest answer.
C.check(child._autoCutoutDone === undefined, 'the cutout decision is re-made for the child');

//--- 5. it does not mutate the parent -------------------------------------------------------------
C.check(parent.collider === 'mesh' && parent.colliderMesh === 'trees_hull.glb',
        "splitting leaves the parent's own config untouched");
C.check(Array.isArray(parent.customLods) && parent.customLods.length === 1,
        "…including its LOD levels");

//--- 6. degenerate input ---------------------------------------------------------------------------
C.check(typeof OL.splitChildConfig(null) === 'object', 'a missing parent config yields an empty config, not a throw');
C.check(Object.keys(OL.splitChildConfig({})).length === 0, 'an empty config stays empty');
//A parent on plain-box collision must not be demoted to something it already was, or promoted.
C.check(OL.splitChildConfig({ collider: 'convex' }).collider === 'convex',
        'a non-mesh collider is left exactly as it was');

C.finish();
