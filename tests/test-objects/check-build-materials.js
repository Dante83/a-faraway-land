//check-build-materials — a compiled world applies the Materials tab exactly as the editor does.
//
//THE BUG: hand-assigned maps live as loose files under objects/textures/ and the ORM routing /
//flat overrides only in config.materialTextures. The editor re-applied both on every load; the
//compiled runtime never did, and Compile Land never shipped the files. So a build showed the bare
//GLB: the base colour where an albedo had been assigned (solid WHITE), and — with an ORM routed
//to "no metal" — three reading blue as metalness, i.e. chrome with nothing to reflect (solid
//BLACK). These checks drive the real ObjectLibrary/ObjectMaterial exports the runtime now calls.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OL = ALand.runtime.ObjectLibrary;

function tex(url){
  return { isTexture: true, url: url, image: { width: 8, height: 8, data: null }, colorSpace: null,
           needsUpdate: false, clone: function(){ var t = tex(this.url); t._cloned = true; return t; } };
}
const requested = [];
C.THREE.TextureLoader = function(){
  this.load = function(url, ok, _p, err){
    requested.push(url);
    if(/missing/.test(url)) err(new Error('404')); else ok(tex(url));
  };
};
function mat(name){
  return { name: name, userData: {}, color: null, roughness: 0.5, metalness: 0,
           normalScale: { x: 1, y: 1 }, side: 0, needsUpdate: false,
           map: null, metalnessMap: null, roughnessMap: null, aoMap: null };
}
function sceneOf(m){
  const mesh = { isMesh: true, name: 'mesh0', material: m, geometry: { attributes: { position: { count: 3 } } } };
  return { traverse: function(fn){ fn(mesh); } };
}

//--- 1. the collector names only files ----------------------------------------------------------
{
  const cfg = {
    materialTextures: { Bark: { albedo: 'a.png', orm: 'o.png', normal: null, ormMetal: false,
                                sides: 'double', metalnessValue: 0, normalFlipY: true } },
    lodMaterialTextures: { 1: { Bark_LOD1: { albedo: 'a.png', emissive: 'e.png' } } }
  };
  const names = OL.materialTextureNames(cfg);
  C.check(names.join(',') === 'a.png,o.png,e.png',
          'materialTextureNames lists every map file across levels, once each (' + names.join(',') + ')');
  C.check(names.indexOf('double') < 0, '…never the sidedness string, a flag or a cleared (null) channel');
  C.check(OL.materialTextureNames({}).length === 0 && !OL.hasMaterialConfig({}), 'an untouched asset names nothing');
  C.check(OL.hasMaterialConfig({ materialTextures: { Bark: { metalnessValue: 0 } } }),
          'a record with only overrides still counts — it has to be applied, file or not');
}

//--- 2. the runtime applies it -------------------------------------------------------------------
{
  const m = mat('Bark');
  const asset = { scene: sceneOf(m), config: {
    materialTextures: { Bark: { albedo: 'bark_albedo.png', orm: 'bark_orm.png', ormMetal: false, metalnessValue: 0 } } } };
  let called = false;
  OL.applyMaterialConfigFrom(asset, function(n){ return 'world/objects/textures/' + n; }, function(){ called = true; });
  C.check(called, 'applyMaterialConfigFrom calls back once its textures have landed');
  C.check(requested.indexOf('world/objects/textures/bark_albedo.png') >= 0, '…fetching from objects/textures/ beside the build');
  C.check(m.map && /bark_albedo/.test(m.map.url), 'the assigned albedo is ON the material (no bare white base colour)');
  C.check(m.roughnessMap && m.aoMap, 'the ORM feeds roughness and AO as routed');
  C.check(m.metalnessMap === null && m.metalness === 0,
          'an ORM routed to "no metal" does NOT become metalness (no chrome, no black)');
}

//--- 3. a missing file degrades, it does not hang the load ------------------------------------------
{
  const m = mat('Rock');
  const asset = { scene: sceneOf(m), config: { materialTextures: { Rock: { albedo: 'missing.png', metalnessValue: 0 } } } };
  let called = false;
  const warn = console.warn; console.warn = function(){};
  OL.applyMaterialConfigFrom(asset, function(n){ return n; }, function(){ called = true; });
  console.warn = warn;
  C.check(called, 'a 404 still calls back, so the object still renders');
}

//--- 4. an asset with no record is left alone and costs no fetch ---------------------------------------
{
  const before = requested.length, m = mat('Plain');
  let called = false;
  OL.applyMaterialConfigFrom({ scene: sceneOf(m), config: {} }, function(n){ return n; }, function(){ called = true; });
  C.check(called && requested.length === before && m.map === null, 'no record: no fetch, nothing touched');
}

//--- 5. a build finishes a model exactly as the editor does -----------------------------------------
//The firepit case: no Materials-tab record at all, solid black in the build only. The editor
//coerces unlit/Phong materials to PBR (or adopt() skips them: no SI photometry, black) and drops
//maps whose image never arrived (a texture with no pixels samples black). ObjectScene now runs
//the same ObjectLibrary.prepareLoadedScene.
{
  let made = 0;
  C.THREE.MeshStandardMaterial = function(spec){
    made++; this.isMeshStandardMaterial = true; this.userData = {};
    for(const k in spec) this[k] = spec[k];
  };
  C.THREE.Color = C.THREE.Color || function(){ this.clone = function(){ return this; }; };
  const unlit = { isMeshBasicMaterial: true, name: 'Embers', userData: {}, map: null,
                  color: { clone(){ return this; } }, dispose(){}, side: 0, opacity: 1 };
  const deadMap = { isTexture: true, image: { width: 0, height: 0 } };
  const broken = mat('Stone'); broken.isMeshStandardMaterial = true; broken.map = deadMap;
  const meshes = [
    { isMesh: true, name: 'fire', material: unlit, geometry: { attributes: { position: { count: 3 } }, groups: [] } },
    { isMesh: true, name: 'ring', material: broken, geometry: { attributes: { position: { count: 3 } }, groups: [] } }];
  const asset = { name: 'firepit', config: { occlusion: 'solid' },
                  scene: { traverse(fn){ meshes.forEach(fn); } } };
  OL.prepareLoadedScene(asset, true);
  C.check(meshes[0].material.isMeshStandardMaterial && made >= 1,
          'an unlit (MeshBasicMaterial) material is coerced to PBR, so adopt() lights it instead of skipping it');
  C.check(meshes[1].material.map === null, 'a map whose image never arrived is dropped (it would sample black)');
  C.check(typeof meshes[0].material.userData.alandMatKey === 'string',
          'material slot keys are stamped, so Materials-tab records find their material in the build');
}

C.finish('the build applies the Materials tab');
