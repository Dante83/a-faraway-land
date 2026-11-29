//check-material-slots — the identity and assignment of a mesh's material slots.
//
//THE INVARIANT: a texture the user hand-assigns to a material has to find the SAME material
//again after the project is reopened. That is not free. save.js re-exports every FBX/OBJ asset
//through GLTFExporter and reloads it through GLTFLoader, which mints brand new material objects
//with brand new uuids — so the key can only be built from what the exporter serializes (`name`
//and `userData`). These checks pin the derivation and, more importantly, pin that a key once
//stamped is never re-derived: a rename or a reordered traverse must not silently repoint an
//assignment at a different material.
//
//They also pin the assignment pass itself, whose subtle rule is that an UNRESOLVED filename
//(the file hasn't been fetched yet, or the fetch failed) leaves the slot alone, while an
//explicit null clears it. Collapse those two and a partial texture load wipes working maps.
const C = require('./common.js');
const ALand = C.loadRuntime();
const OM = ALand.runtime.ObjectMaterial;

//--- stubs ---------------------------------------------------------------------------------
function color(hex){
  return {
    _hex: hex,
    getHexString: function(){ return this._hex; },
    set: function(v){ this._hex = String(v).replace('#', ''); return this; }
  };
}
function mat(name, extra){
  var m = { name: name, userData: {}, color: color('ffffff'), roughness: 1, metalness: 0,
            normalScale: { x: 1, y: 1 }, emissive: { _h: 0, getHex: function(){ return this._h; },
                                                     setHex: function(h){ this._h = h; } },
            needsUpdate: false };
  for(var k in (extra || {})) m[k] = extra[k];
  return m;
}
//A scene is only ever touched through traverse(), so this is the whole surface.
function scene(meshes){
  return { traverse: function(fn){ meshes.forEach(fn); } };
}
function mesh(name, material, tris){
  return { isMesh: true, name: name, material: material,
           geometry: { attributes: { position: { count: tris * 3 } } } };
}
function tex(id){
  return { isTexture: true, id: id, image: { width: 8, height: 8 }, colorSpace: null,
           needsUpdate: false,
           clone: function(){ var t = tex(this.id); t._cloned = true; return t; } };
}

//--- 1. one slot per distinct MATERIAL, not per mesh -----------------------------------------
var shared = mat('Bark');
var slots = OM.materialSlots(scene([mesh('trunk', shared, 100), mesh('branch', shared, 40),
                                    mesh('leaves', mat('Leaf'), 200)]));
C.check(slots.length === 2, 'a material used by two meshes is ONE slot, not two');
C.check(slots[0].tris === 140, "…and its triangle count is the sum of every mesh that uses it");
C.check(slots[0].meshes.join(',') === 'trunk,branch', '…listing the meshes it covers');
C.check(slots[1].tris === 200, 'the second material keeps its own count');

//--- 2. key derivation ------------------------------------------------------------------------
C.check(slots[0].key === 'Bark' && slots[1].key === 'Leaf',
        'a unique, non-empty material name IS the key — it round-trips through the GLB');

//A duplicated name cannot address a single material, so both fall back to position.
var dup = OM.materialSlots(scene([mesh('a', mat('Mat'), 1), mesh('b', mat('Mat'), 1)]));
C.check(dup[0].key === 'slot0' && dup[1].key === 'slot1',
        'duplicated names fall back to positional keys rather than colliding');

var blank = OM.materialSlots(scene([mesh('a', mat(''), 1), mesh('b', mat('Named'), 1)]));
C.check(blank[0].key === 'slot0', 'a blank name falls back to a positional key');
C.check(blank[1].key === 'Named', '…without dragging its neighbours down with it');

//--- 3. the stamp is authoritative once written -------------------------------------------------
//This is the check that matters. If the key were re-derived on every enumeration, renaming a
//material — or an exporter reordering the traverse — would repoint every assignment made
//against the old key at a different material, silently.
var m1 = mat('Original');
var sc = scene([mesh('m', m1, 10)]);
OM.materialSlots(sc);
C.check(m1.userData.alandMatKey === 'Original', 'the derived key is stamped into userData');
m1.name = 'Renamed';
C.check(OM.materialSlots(sc)[0].key === 'Original',
        'a rename does NOT change the key — the stamp wins over the name');

var preStamped = mat('IgnoreMe', { userData: { alandMatKey: 'fromTheGLB' } });
C.check(OM.materialSlots(scene([mesh('m', preStamped, 1)]))[0].key === 'fromTheGLB',
        'a key that came back from a reloaded GLB is used as-is');

//--- 4. applyMaterialConfig: absent vs unresolved vs explicitly null ------------------------------
function applyTo(m, cfg, pool){
  return OM.applyMaterialConfig(scene([mesh('m', m, 1)]), cfg, function(n){ return pool[n] || null; });
}

//ABSENT: the channel isn't mentioned, so whatever the file shipped stays.
var keep = mat('K', { map: tex('fromFile') });
applyTo(keep, { K: { roughnessValue: 0.5 } }, {});
C.check(keep.map && keep.map.id === 'fromFile', 'a channel the config never mentions is left alone');
C.check(keep.roughness === 0.5, 'a numeric override applies');

//UNRESOLVED: the config names a file we could not fetch. Clearing here would wipe a working map
//every time a partial texture set loads.
var partial = mat('P', { map: tex('fromFile') });
applyTo(partial, { P: { albedo: 'missing.png' } }, {});
C.check(partial.map && partial.map.id === 'fromFile',
        'an unresolvable filename leaves the existing map in place rather than nulling it');

//EXPLICIT NULL: the user removed the map, and that has to outlive a reload.
var cleared = mat('C', { map: tex('fromFile') });
applyTo(cleared, { C: { albedo: null } }, {});
C.check(cleared.map === null, 'an explicit null clears the slot');

//--- 5. surface-map channel routing -----------------------------------------------------------------
//ONE surface slot serves both a packed ORM and a lone greyscale roughness map — which channels it
//actually feeds is per-map data, not a second file picker.
var orm = mat('O');
applyTo(orm, { O: { orm: 'orm.png' } }, { 'orm.png': tex('orm') });
C.check(orm.aoMap && orm.roughnessMap && orm.metalnessMap, 'a surface map defaults to feeding all three slots');
C.check(orm.aoMap === orm.roughnessMap && orm.roughnessMap === orm.metalnessMap,
        '…with the SAME texture object — that is what "packed into R/G/B" means to three');

//A greyscale roughness map routed into metalness would make every blade of grass chrome.
var rough = mat('R');
applyTo(rough, { R: { orm: 'rough.png', ormAo: false, ormRough: true, ormMetal: false } },
        { 'rough.png': tex('rough') });
C.check(rough.roughnessMap && rough.roughnessMap.id === 'rough', 'a rough-only map feeds roughness');
C.check(rough.aoMap === null && rough.metalnessMap === null, '…and nothing else');

//THE FACTOR MULTIPLIES THE MAP in three (roughness = roughnessFactor * texel.g), so a channel
//taken from a map must have its factor pinned at 1 or a stale slider silently scales it.
C.check(rough.roughness === 1, 'a channel fed by a map pins its factor to 1');
C.check(rough.metalness === 0, '…while an unmapped channel keeps the flat value');
var mixed = mat('MX');
applyTo(mixed, { MX: { orm: 'rough.png', ormAo: false, ormRough: true, ormMetal: false,
                       roughnessValue: 0.2, metalnessValue: 0.8 } }, { 'rough.png': tex('rough') });
C.check(mixed.roughness === 1, 'a stale roughness slider cannot darken the roughness map behind it');
C.check(mixed.metalness === 0.8, 'the slider still drives the channel that has no map');

//A surface map THE FILE SHIPPED (no `orm` in the config) obeys the channel switches too — the
//metalness slider did nothing on an imported GLB's own ORM map because only an editor-assigned map
//read them: the map stayed bound, the factor stayed pinned at 1, and the slider could not move it.
var shippedT = tex('glbOrm');
var glb = mat('G', { aoMap: shippedT, roughnessMap: shippedT, metalnessMap: shippedT, metalness: 1 });
applyTo(glb, { G: { ormMetal: false, metalnessValue: 0.35 } }, {});
C.check(glb.metalnessMap === null, "switching off a shipped map's metalness takes it off the material");
C.check(glb.metalness === 0.35, '…and the metalness slider drives it (' + glb.metalness + ')');
C.check(glb.roughnessMap === shippedT && glb.aoMap === shippedT, '…while its other channels keep the shipped map');
applyTo(glb, { G: { ormMetal: true, metalnessValue: 0.35 } }, {});
C.check(glb.metalnessMap === shippedT && glb.metalness === 1, 'switching it back on restores the shipped map (factor pinned to 1 again)');

//--- 6. face sidedness --------------------------------------------------------------------------
var sides = mat('S', { side: 0 });
applyTo(sides, { S: { sides: 'double' } }, {});
C.check(sides.side === 2 /* DoubleSide */, 'a card can be forced to draw both faces');
applyTo(sides, { S: { sides: 'front' } }, {});
C.check(sides.side === 0 /* FrontSide */, '…and forced back');
var autoSide = mat('AS', { side: 2 });
applyTo(autoSide, { AS: { sides: 'auto' } }, {});
C.check(autoSide.side === 2, "'auto' leaves whatever the cutout detector decided");

var em = mat('E');
applyTo(em, { E: { emissive: 'glow.png' } }, { 'glow.png': tex('glow') });
C.check(em.emissive.getHex() === 0xffffff,
        'assigning an emissive map lifts material.emissive off black, which would otherwise multiply it away');

//--- 7. colour space --------------------------------------------------------------------------------
var cs = mat('CS');
applyTo(cs, { CS: { albedo: 'a.png', normal: 'n.png' } }, { 'a.png': tex('a'), 'n.png': tex('n') });
C.check(cs.map.colorSpace === 'srgb', 'albedo is tagged sRGB');
C.check(cs.normalMap.colorSpace === '', 'a normal map is linear — tagging it sRGB would bend every surface');

//One file used at two colour spaces cannot be one Texture. It must not be decoded twice either.
var two = mat('TWO');
var decodes = 0;
OM.applyMaterialConfig(scene([mesh('m', two, 1)]), { TWO: { albedo: 'x.png', orm: 'x.png' } },
                       function(){ decodes++; return tex('x'); });
C.check(decodes === 1, 'one file is resolved once even when two channels want it');
C.check(two.map !== two.aoMap, '…and cloned for the second channel, since they need different colour spaces');
C.check(two.map.colorSpace === 'srgb' && two.aoMap.colorSpace === '', '…each tagged correctly');

//--- 8. normal Y-flip -----------------------------------------------------------------------------------
var nf = mat('NF');
applyTo(nf, { NF: { normal: 'n.png', normalFlipY: true } }, { 'n.png': tex('n') });
C.check(nf.normalScale.y === -1, 'DX-authored normal maps flip normalScale.y');
applyTo(nf, { NF: { normal: 'n.png', normalFlipY: false } }, { 'n.png': tex('n') });
C.check(nf.normalScale.y === 1, '…and flip back');

C.finish();
