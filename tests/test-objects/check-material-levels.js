//check-material-levels — per-LOD material assignment and the inheritance between levels.
//
//THE PROBLEM: each attached LOD is a separate mesh with its OWN materials. LOD0 and LOD1 are
//normally the same plant on the same UVs, so making you assign the same three maps twice is pure
//busywork — but an impostor is a single billboard with a completely different atlas, so it must
//be able to say no. Hence: a level with nothing set of its own inherits the level below, and the
//first edit forks it.
//
//INHERITANCE IS BY SLOT INDEX, and that is the whole subtlety. A LOD mesh's materials are
//different objects with different names, so there is no key to match on — "the nth material of
//the nth level" is the only correspondence the data actually supports. These checks pin that,
//and pin that a fork copies the WHOLE inherited record rather than starting from a bare object
//(otherwise nudging one slider would silently drop every map the level was borrowing).
const C = require('./common.js');
const ALand = C.loadRuntime();
const OM = ALand.runtime.ObjectMaterial;

function mat(name){
  return { name: name, userData: {}, color: null, roughness: 1, metalness: 0,
           normalScale: { x: 1, y: 1 }, side: 0, needsUpdate: false };
}
function scene(mats){
  const meshes = mats.map((m, i) => ({ isMesh: true, name: 'mesh' + i, material: m,
                                       geometry: { attributes: { position: { count: 3 } } } }));
  return { traverse: function(fn){ meshes.forEach(fn); } };
}

//An asset as the library holds one: a base scene plus two attached LOD scenes. The LOD materials
//are deliberately named DIFFERENTLY from the base's — that is the realistic case, and the one
//that would break a key-matched inheritance.
function makeLib(){
  const lib = new ALand.runtime.ObjectLibrary();
  const base = mat('Kentucky_Mat');
  const lod1 = mat('Kentucky_LOD1_Mat');
  const lod2 = mat('Impostor_Mat');
  const asset = {
    id: 'obj-1', name: 'kentucky', config: {},
    scene: scene([base]),
    _lodScenes: [scene([lod1]), scene([lod2])],
  };
  lib.assets.push(asset);
  //The thumbnail render is a real WebGL path with nothing to render into here. It is already
  //wrapped in a try/catch, so the only cost is a stack trace per edit drowning the output.
  lib._renderThumbnail = function(){ return null; };
  return { lib, asset, base, lod1, lod2 };
}

//--- 1. levels are counted from the attached scenes -----------------------------------------------
{
  const { lib } = makeLib();
  C.check(lib.levelCount('obj-1') === 3, 'the base mesh plus two attached LODs is three levels');
  C.check(lib.levelCount('nope') === 0, 'an unknown asset has no levels');
}

//--- 2. inheritance by SLOT INDEX, across differently-named materials -------------------------------
{
  const { lib, asset } = makeLib();
  asset.config.materialTextures = { 'Kentucky_Mat': { albedo: 'a.png', ormRough: true } };

  const l0 = lib.materialSlots('obj-1', 0);
  C.check(l0[0].key === 'Kentucky_Mat', 'level 0 reports its own material key');
  C.check(l0[0].cfg.albedo === 'a.png', '…with its own record');
  C.check(l0[0].inherited === false, '…which is not inherited');

  const l1 = lib.materialSlots('obj-1', 1);
  C.check(l1[0].key === 'Kentucky_LOD1_Mat', "level 1 reports ITS material key, not level 0's");
  C.check(l1[0].cfg.albedo === 'a.png', "…but the record in force is level 0's, matched by index");
  C.check(l1[0].inherited === true, '…and it is flagged as inherited so the UI can say so');

  //The chain keeps walking down: level 2 has nothing, level 1 has nothing, level 0 does.
  const l2 = lib.materialSlots('obj-1', 2);
  C.check(l2[0].cfg.albedo === 'a.png', 'inheritance walks all the way down, not just one step');
  C.check(l2[0].inherited === true, '…still marked inherited');
}

//--- 3. a level with its own record does NOT inherit -------------------------------------------------
//The impostor case: one billboard, its own atlas, nothing to do with the base mesh's maps.
{
  const { lib, asset } = makeLib();
  asset.config.materialTextures = { 'Kentucky_Mat': { albedo: 'a.png' } };
  asset.config.lodMaterialTextures = { 2: { 'Impostor_Mat': { albedo: 'atlas.png' } } };

  const l2 = lib.materialSlots('obj-1', 2);
  C.check(l2[0].cfg.albedo === 'atlas.png', 'a level that sets its own map keeps it');
  C.check(l2[0].inherited === false, '…and is not marked inherited');
  //…and does not disturb the level between it and the base.
  C.check(lib.materialSlots('obj-1', 1)[0].cfg.albedo === 'a.png', 'the level below is unaffected');
}

//--- 4. editing an inherited level FORKS it, whole -----------------------------------------------------
//The bug this guards: creating a bare record for the edited key would drop every other value the
//level was borrowing, so nudging one slider would strip the maps off that LOD.
{
  const { lib, asset } = makeLib();
  asset.config.materialTextures = {
    'Kentucky_Mat': { albedo: 'a.png', normal: 'n.png', orm: 'o.png',
                      ormAo: true, ormRough: true, ormMetal: true },
  };
  C.check(lib.materialSlots('obj-1', 1)[0].inherited === true, 'level 1 starts out inheriting');

  lib.setMaterialParam('obj-1', 1, 'Kentucky_LOD1_Mat', 'ormMetal', false);

  const l1 = lib.materialSlots('obj-1', 1)[0];
  C.check(l1.inherited === false, 'the edit forks the level into its own record');
  C.check(l1.cfg.ormMetal === false, '…carrying the change');
  C.check(l1.cfg.albedo === 'a.png' && l1.cfg.normal === 'n.png' && l1.cfg.orm === 'o.png',
          '…and every map it was borrowing came with it');
  C.check(l1.cfg.ormAo === true && l1.cfg.ormRough === true, '…including the flags it did not touch');

  //The level it forked FROM must be untouched — a fork is a copy, not a move.
  const l0 = lib.materialSlots('obj-1', 0)[0];
  C.check(l0.cfg.ormMetal === true, 'level 0 keeps its own value');
  C.check(asset.config.lodMaterialTextures[1]['Kentucky_LOD1_Mat'].albedo === 'a.png',
          'the fork is stored under level 1, keyed by LEVEL 1\'s material name');
}

//--- 5. a cleared channel on an inheriting level is an OVERRIDE, not a hole ---------------------------
//"No map here" has to beat "the level below has one", or you could never remove an inherited map.
{
  const { lib, asset } = makeLib();
  asset.config.materialTextures = { 'Kentucky_Mat': { albedo: 'a.png', normal: 'n.png' } };
  lib.clearMaterialTexture('obj-1', 2, 'Impostor_Mat', 'albedo');

  const l2 = lib.materialSlots('obj-1', 2)[0];
  C.check(l2.inherited === false, 'clearing a channel forks the level');
  C.check('albedo' in l2.cfg && l2.cfg.albedo === null, 'the removal is recorded as an explicit null');
  //…and the fork keeps the OTHER inherited maps. Dropping them here is the same bug as in
  //setMaterialParam: removing one map would strip the rest of the set off that level.
  C.check(l2.cfg.normal === 'n.png', 'the maps it was NOT clearing survive the fork');
  //Level 1 still inherits the base's albedo — one level opting out is not all of them.
  C.check(lib.materialSlots('obj-1', 1)[0].cfg.albedo === 'a.png', 'other levels still inherit');
}

//--- 6. parameters are validated ------------------------------------------------------------------------
{
  const { lib, asset } = makeLib();
  lib.setMaterialParam('obj-1', 0, 'Kentucky_Mat', 'sides', 'double');
  C.check(asset.config.materialTextures['Kentucky_Mat'].sides === 'double', 'a known param is written');
  lib.setMaterialParam('obj-1', 0, 'Kentucky_Mat', 'somethingElse', 1);
  C.check(!('somethingElse' in asset.config.materialTextures['Kentucky_Mat']),
          'an unknown param is refused rather than written into the saved config');
  //Level 0 must keep using the flat `materialTextures` key it has always used, so nothing that
  //already reads it (save.js, splitChildConfig) has to learn a second shape.
  C.check(!asset.config.lodMaterialTextures || !asset.config.lodMaterialTextures[0],
          'level 0 stays in materialTextures, not in the per-LOD store');
}

C.finish();
