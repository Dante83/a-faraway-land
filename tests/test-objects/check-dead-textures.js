//check-dead-textures — dropping map slots whose image never arrived.
//
//THE INVARIANT this pins is a rendering fact that is easy to forget and expensive to rediscover:
//a THREE.Texture whose `image` never loaded samples BLACK, not white. An FBX names its maps by
//the authoring machine's absolute path, so importing one whose textures aren't on this machine
//produces a material full of perfectly valid Textures with no pixels — and the mesh renders
//solid black while the import reports healthy triangle counts and no error. Dropping the dead
//slots is what turns "broken" into "untextured", which is a state a tint can then rescue.
//
//The other half of the invariant is TIMING: this may only run once a format's loads have
//settled, because "no image yet" and "no image ever" look identical. FBX parses synchronously
//and loads its images over the following frames, which is why ObjectLibrary calls this from
//_alTexturesSettled for FBX and inline for the formats that resolve before returning.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OM = ALand.runtime.ObjectMaterial;

function scene(meshes){ return { traverse: function(fn){ meshes.forEach(fn); } }; }
function mesh(material){ return { isMesh: true, name: 'm', material: material }; }
function dead(){ return { isTexture: true, image: null }; }
function live(){ return { isTexture: true, image: { width: 64, height: 64 } }; }
//A DataTexture/CompressedTexture carries raw bytes rather than an <img> — very much alive.
function dataTex(){ return { isTexture: true, image: { data: new Uint8Array(16), width: 2, height: 2 } }; }

//--- 1. the basic sweep ------------------------------------------------------------------------
var m = { map: dead(), normalMap: live(), roughnessMap: dead(), needsUpdate: false };
C.check(OM.dropDeadTextures(scene([mesh(m)])) === 2, 'both image-less maps are counted');
C.check(m.map === null && m.roughnessMap === null, '…and nulled, so they stop sampling black');
C.check(m.normalMap !== null, 'a decoded map is kept');
C.check(m.needsUpdate === true, 'the material is flagged for recompile — the map defines just changed');

//--- 2. what counts as decoded -------------------------------------------------------------------
var d = { map: dataTex(), needsUpdate: false };
C.check(OM.dropDeadTextures(scene([mesh(d)])) === 0, 'a DataTexture with raw bytes is not dead');
C.check(d.map !== null && d.needsUpdate === false, '…and is left completely alone');

var zero = { map: { isTexture: true, image: { width: 0, height: 0 } } };
C.check(OM.dropDeadTextures(scene([mesh(zero)])) === 1, 'a zero-sized image is dead');

//--- 3. every slot an import can populate ----------------------------------------------------------
//bumpMap earns its place here for the same reason it does in coerceStandard: Blender's FBX
//exporter writes NORMAL maps into the Bump slot, so it is a slot real imports actually fill.
var all = {};
OM.MAP_SLOTS.forEach(function(k){ all[k] = dead(); });
C.check(OM.dropDeadTextures(scene([mesh(all)])) === OM.MAP_SLOTS.length,
        'every map slot the importer can populate is swept (' + OM.MAP_SLOTS.length + ' of them)');
C.check(OM.MAP_SLOTS.indexOf('bumpMap') >= 0,
        "…including bumpMap, where Blender's FBX exporter puts normal maps");

//--- 4. a shared material is visited once ------------------------------------------------------------
//Materials are routinely shared across meshes. Counting one dead map twice would make the
//"N textures dropped" number a lie, and re-nulling an already-null slot must not re-count.
var sharedMat = { map: dead() };
C.check(OM.dropDeadTextures(scene([mesh(sharedMat), mesh(sharedMat)])) === 1,
        'a material shared by two meshes is swept once');

//--- 5. idempotent ----------------------------------------------------------------------------------
var twice = { map: dead(), normalMap: live() };
OM.dropDeadTextures(scene([mesh(twice)]));
C.check(OM.dropDeadTextures(scene([mesh(twice)])) === 0, 'a second sweep finds nothing to do');
C.check(twice.normalMap !== null, '…and still has not touched the live map');

//--- 6. a material stripped bare is still renderable ---------------------------------------------------
//This is the whole point: the fallback is a plain lit MeshStandardMaterial, which is grey, not
//an error and not a hole. Everything the shading pipeline keys off has to survive the sweep.
var bare = { map: dead(), normalMap: dead(), isMeshStandardMaterial: true,
             color: {}, roughness: 1, metalness: 0, userData: {} };
OM.dropDeadTextures(scene([mesh(bare)]));
C.check(bare.isMeshStandardMaterial === true && bare.color != null,
        'a material that loses every map is still a lit PBR material, not a broken one');

//--- 7. degenerate inputs ------------------------------------------------------------------------------
C.check(OM.dropDeadTextures(null) === 0, 'no scene → nothing to do');
C.check(OM.dropDeadTextures(scene([{ isMesh: true, material: null }])) === 0, 'a mesh with no material is skipped');
C.check(OM.dropDeadTextures(scene([mesh([dead0(), { map: live() }])])) === 1, 'a multi-material mesh is swept per material');
function dead0(){ return { map: dead() }; }

C.finish();
