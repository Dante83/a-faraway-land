//check-compile — the dist/ build plan: what gets shipped, what gets stripped, and the two
//rules that make a build survive a dumb static host.
//
//  1. distMapJson strips the inline material thumbnails but keeps the contract intact, and
//     the result still passes ALand.core.validateMap with ZERO errors
//  2. every shipped URL is project-relative — no leading slash, no scheme. An absolute path
//     works on the dev server and breaks the instant the build is served from a subdirectory
//  3. sparse pyramids are planned from their `wrote`/`wetTiles` index and NEVER by probing;
//     dense ones are enumerated from the pyramid geometry
//  4. the plan never names a tile the index does not claim (over-stating poisons TileStreamer,
//     whose 404 cache is permanent)
//  5. the shipped runtime list excludes bake-time-only code
//  6. the generated index.html is self-contained and references only ./lib and ./map.json
//
//Runs against the REAL worlds in ../../../a-faraway-project when they are present, and
//against synthetic maps otherwise, so it is meaningful on a fresh checkout.
//
//Run: node tests/test-project-file/check-compile.js   (exit 0 = all pass)

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const PROJECTS = path.resolve(ROOT, '../a-faraway-project');

//--- load the schema validator + compile.js under a browser-ish stub ------------------------
const ALand = { VERSION: '0.1.0' };
//version.js first — validateMap compares the map's schema version through parseVersion.
['src/js/core/version.js', 'src/js/core/schema.js']
  .forEach(f => new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand));

const B = {
  projectPath: rel => 'w/' + rel,
  projectUrl:  rel => '/projects/w/' + rel,
  //The real one, lifted verbatim from project-file.js so the test exercises the true
  //composition (distMapJson builds ON cleanMapJson) rather than a lookalike.
  cleanMapJson: function(mapJson){
    if(mapJson && mapJson.materialArrays){
      mapJson = Object.assign({}, mapJson);
      delete mapJson.materialArrays;
    }
    return (function strip(v){
      if(Array.isArray(v)) return v.map(strip);
      if(v && typeof v === 'object'){
        const out = {};
        Object.keys(v).forEach(k => { if(k.charAt(0) !== '_') out[k] = strip(v[k]); });
        return out;
      }
      return v;
    })(mapJson);
  }
};
global.window = { ALandEditor: B, ALand };
global.ALand = ALand;
new Function(fs.readFileSync(path.resolve(ROOT, 'editor/src/compile.js'), 'utf8'))();

let pass = 0, fail = 0;
function assert(cond, msg){ if(cond){ pass++; } else { fail++; console.error('  ✗ ' + msg); } }

function realWorlds(){
  if(!fs.existsSync(PROJECTS)) return [];
  return fs.readdirSync(PROJECTS)
    .map(n => path.join(PROJECTS, n, 'map.json'))
    .filter(p => fs.existsSync(p))
    .map(p => ({name: path.basename(path.dirname(p)), map: JSON.parse(fs.readFileSync(p, 'utf8'))}));
}

//A synthetic map exercising every source kind, including the sparse ones a fresh checkout
//has never baked.
function syntheticMap(){
  return {
    version: '0.1.0',
    bounds: {size: [1024, 1024], heightEncoding: [0, 1000], verticalRange: [0, 500]},
    sources: {
      height: {type: 'heightmap-png', url: 'tiles/height/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 2},
      splat:  {type: 'splatmap-rgba', url: 'tiles/splat/{lod}/{x}_{y}.png',  tileSize: 256, maxLod: 2},
      waterLevel: {type: 'water-level-png', url: 'tiles/water-level/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 2},
      light:   {type: 'light-png',    url: 'tiles/light/{lod}/{x}_{y}.png',    tileSize: 256, maxLod: 2},
      lightGI: {type: 'light-gi-png', url: 'tiles/light-gi/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 2}
    },
    materials: [{
      name: 'grass', albedo: 'materials/grass/albedo.png', normal: 'materials/grass/normal.png',
      orm: 'materials/grass/orm.png', tiling: 8, heightBlend: 0.3,
      thumb: 'data:image/png;base64,' + 'A'.repeat(20000), folder: 'ground'
    }],
    layers: [{source: 'splat', channelMap: {r: 'grass'}}],
    simulation: {version: '0.1.0', seaLevel: 10, maxDepth: 60, velocityRange: 4,
                 waterTypes: [], bodies: [], waterfalls: [],
                 wetTiles: {0: [[0, 0], [1, 0]], 1: [[0, 0]]}},
    lighting: {version: 1, tiles: {url: 'tiles/light', tileSize: 256, maxLod: 2,
                                   wrote: {0: [[0, 0], [2, 3]], 2: [[0, 0]]}},
               giTiles: {url: 'tiles/light-gi', irradianceRange: 100, wrote: {0: [[0, 0], [2, 3]], 2: [[0, 0]]}}}
  };
}

//--- 1: distMapJson strips the fat, keeps the contract ---------------------------------------
{
  const m = syntheticMap();
  const before = JSON.stringify(m).length;
  const d = B.distMapJson(m, 'abc123');
  const after = JSON.stringify(d).length;

  assert(!d.materials[0].thumb, 'the inline base64 thumbnail is stripped');
  assert(!d.materials[0].folder, 'the editor-only folder grouping is stripped');
  assert(after < before / 2, 'stripping is a real win (' + before + ' → ' + after + ' bytes)');
  //Everything the contract needs survives.
  assert(d.materials[0].albedo === 'materials/grass/albedo.png', 'texture paths survive');
  assert(d.materials[0].tiling === 8 && d.materials[0].heightBlend === 0.3, 'shading params survive');
  assert(JSON.stringify(d.bounds) === JSON.stringify(m.bounds),
    'bounds survive VERBATIM — heightEncoding is the immutable decode denominator');

  const res = ALand.core.validateMap(d);
  assert(res.valid, 'the stripped map still validates');
  assert(res.errors.length === 0, 'zero validation errors (got ' + JSON.stringify(res.errors) + ')');

  //Idempotent: compiling a compiled map must not corrupt the cache-buster.
  const twice = B.distMapJson(d, 'abc123');
  assert(twice.sources.height.url === d.sources.height.url,
    'a second pass does not double-append the cache-buster');
}

//--- 2: every shipped URL is project-relative --------------------------------------------------
{
  const worlds = realWorlds();
  const maps = worlds.length ? worlds : [{name: 'synthetic', map: syntheticMap()}];
  let checked = 0, bad = 0;
  for(const w of maps){
    const d = B.distMapJson(w.map, 'b1');
    Object.keys(d.sources || {}).forEach(k => {
      const u = d.sources[k].url;
      checked++;
      if(u.charAt(0) === '/' || /^[a-z]+:\/\//i.test(u)){ bad++; console.error('    ' + w.name + ': ' + u); }
    });
    (d.materials || []).forEach(mat => {
      ['albedo', 'normal', 'orm', 'height', 'emissive'].forEach(slot => {
        if(typeof mat[slot] !== 'string' || !mat[slot]) return;
        checked++;
        if(mat[slot].charAt(0) === '/' || /^[a-z]+:\/\//i.test(mat[slot])){ bad++; console.error('    ' + w.name + ': ' + mat[slot]); }
      });
    });
  }
  assert(checked > 0, 'found URLs to check (' + checked + ' across ' + maps.length + ' world(s))');
  assert(bad === 0, 'every shipped URL is project-relative — the build works from any subdirectory');
  if(worlds.length) console.log('    (checked real worlds: ' + worlds.map(w => w.name).join(', ') + ')');
}

//--- 2b: an emissive map ships with its material ------------------------------------------------
//map.json names it, so a build without the file logged a failed load and lost the glow (2026-10-14).
{
  const m = syntheticMap();
  m.materials = [{ name: 'lava', albedo: 'materials/lava/albedo.png', normal: 'materials/lava/normal.png',
                   orm: 'materials/lava/orm.png', emissive: 'materials/lava/emissive.png', emissiveIntensity: 400 }];
  const mp = B._planFiles(m, {}).find(p => p.name === 'materials');
  assert(!!mp && mp.files.indexOf('materials/lava/emissive.png') >= 0, 'the emissive map is in the build plan');
  const d = B.distMapJson(m, 'b1');
  assert(d.materials && d.materials[0].emissiveIntensity === 400, 'the emissive strength rides along in map.json');
}

//--- 3 & 4: the plan comes from the indices, never from probing ----------------------------------
{
  const m = syntheticMap();
  const phases = B._planFiles(m, {});
  const byName = {};
  phases.forEach(p => { byName[p.name] = p; });

  //Dense: full pyramid geometry. 1024 m / 256 = 4×4 at lod0, 2×2, 1×1 → 21.
  assert(byName['tiles/height'], 'height is planned');
  assert(byName['tiles/height'].files.length === 16 + 4 + 1,
    'dense height pyramid is enumerated geometrically (got ' + byName['tiles/height'].files.length + ', want 21)');
  assert(byName['tiles/height'].dense === true, 'height is marked dense (a 404 there is a real error)');

  //Sparse: exactly what the index claims, no more.
  assert(byName['tiles/waterLevel'].files.length === 3,
    'water is planned from wetTiles only (got ' + byName['tiles/waterLevel'].files.length + ', want 3)');
  assert(byName['tiles/light'].files.length === 3,
    'light is planned from its wrote index (got ' + byName['tiles/light'].files.length + ', want 3)');
  assert(byName['tiles/lightGI'].files.length === 3,
    'lightGI uses the SAME index as light — both payloads or neither');

  //The exact filenames, so an off-by-one in the template substitution cannot hide.
  const lf = byName['tiles/light'].files.slice().sort();
  assert(JSON.stringify(lf) === JSON.stringify([
    'tiles/light/0/0_0.png', 'tiles/light/0/2_3.png', 'tiles/light/2/0_0.png'
  ].sort()), 'planned light tiles match the index exactly (got ' + JSON.stringify(lf) + ')');

  //Nothing outside the index is ever named — the rule that keeps TileStreamer's permanent
  //404 cache clean on a host with no directory listing.
  const claimed = new Set();
  Object.keys(m.lighting.tiles.wrote).forEach(lod => {
    m.lighting.tiles.wrote[lod].forEach(([x, y]) => claimed.add('tiles/light/' + lod + '/' + x + '_' + y + '.png'));
  });
  assert(byName['tiles/light'].files.every(f => claimed.has(f)),
    'the plan never names a sparse tile the index does not claim');

  //A world with no water/lighting plans no such phase at all.
  const bare = syntheticMap();
  delete bare.sources.waterLevel; delete bare.sources.light; delete bare.sources.lightGI;
  delete bare.simulation; delete bare.lighting;
  const bp = B._planFiles(bare, {});
  assert(!bp.some(p => /water|light/.test(p.name)), 'a bare world plans no water or lighting phases');

  //Sidecars are optional: a 404 there is absence, not failure.
  const side = phases.find(p => p.name === 'sidecars');
  assert(side && side.optional === true, 'sidecars are optional (a world with no sound has no soundscape.json)');
  assert(side.files.includes('lighting-probes.bin') && side.files.includes('lights.json'),
    'the lighting sidecars are in the plan');

  //Objects are remapped into the folder-per-asset layout the LOD slice will need.
  const withObjs = B._planFiles(m, {objects: {assets: [{id: 'obj-2', file: 'obj-2.glb'}]}});
  const op = withObjs.find(p => p.name === 'objects');
  assert(op && op.remap['objects/obj-2.glb'] === 'objects/obj-2/lod0.glb',
    'objects ship as objects/<id>/lod0.glb so lods[] becomes real data');

  //The Materials tab's loose maps ride along at the same path. Without them a build rendered the
  //bare GLB — white where an albedo had been assigned, chrome-black where an ORM lost its routing.
  //compile.js names them through ObjectLibrary.materialTextureNames (the editor always has it).
  ALand.runtime = {ObjectMaterial: {TEX_CHANNELS: [{key: 'albedo'}, {key: 'normal'}, {key: 'orm'}, {key: 'emissive'}]}};
  new Function('ALand', fs.readFileSync(path.resolve(ROOT, 'src/js/runtime/objects/ObjectLibrary.js'), 'utf8'))(ALand);
  const texd = B._planFiles(m, {objects: {assets: [
    {id: 'obj-3', file: 'obj-3.glb', config: {materialTextures: {Bark: {albedo: 'obj-3_L0_Bark_albedo.png', orm: 'shared.png', sides: 'double'}}}},
    {id: 'obj-4', file: 'obj-4.glb', config: {materialTextures: {Leaf: {orm: 'shared.png', ormMetal: false}}}}]}})
    .find(p => p.name === 'objects');
  assert(texd && texd.files.includes('objects/textures/obj-3_L0_Bark_albedo.png') && texd.files.includes('objects/textures/shared.png'),
    'hand-assigned object textures ship under objects/textures/');
  assert(texd.files.filter(f => f === 'objects/textures/shared.png').length === 1 && !texd.files.some(f => /double/.test(f)),
    '…once each, and never a flag value mistaken for a file');
  assert(!texd.remap['objects/textures/shared.png'],
    '…at the same path the runtime fetches');
  //They go through the size pass as kind 'texture': the original is copied UNCHANGED and an opaque
  //map gets a .ktx2 beside it (optimize-dist.mjs textureAsset), encoded by what the map is for.
  const topt = (n) => (texd.optimize || {})['objects/textures/' + n] || {};
  assert(topt('shared.png').kind === 'texture' && topt('shared.png').opts.map === 'orm',
    '…through the size pass as a texture, a surface map encoded as linear data');
  assert(topt('obj-3_L0_Bark_albedo.png').opts && topt('obj-3_L0_Bark_albedo.png').opts.map === 'albedo',
    '…and an albedo as sRGB colour');
  const mixed = B._planFiles(m, {objects: {assets: [
    {id: 'obj-5', file: 'obj-5.glb', config: {materialTextures: {A: {albedo: 'both.png'}, B: {orm: 'both.png'}, C: {normal: 'n.png'}}}}]}})
    .find(p => p.name === 'objects').optimize;
  assert(mixed['objects/textures/both.png'].opts.map === null && mixed['objects/textures/n.png'].opts.map === 'normal',
    '…a map used both as colour and as data gets no codec (no .ktx2); a normal map gets the normal one');
  //…and the end-of-compile tidy must not delete them again. It removes every top-level entry of
  //dist/objects/ it is not told to keep, and it used to keep only the asset folders — so the
  //textures were copied and then pruned in the same compile, and every build 404'd on them.
  const shippedT = {objects: {assets: [
    {id: 'obj-64', file: 'obj-64.glb', config: {materialTextures: {Barrel_color: {albedo: 'obj-64_L0_Barrel_color_albedo.png'}}}}]}};
  const objKeep = B._pruneJobs(shippedT).find(j => j[0] === 'objects')[1];
  assert(objKeep.includes('obj-64') && objKeep.includes('textures'),
    'the dist tidy keeps objects/textures/ when the build ships Materials-tab maps');
  const plainKeep = B._pruneJobs({objects: {assets: [{id: 'obj-1', file: 'obj-1.glb', config: {}}]}}).find(j => j[0] === 'objects')[1];
  assert(!plainKeep.includes('textures'), '…and still tidies it away when nothing uses it');
  delete ALand.runtime;
}

//--- 5: the shipped runtime excludes bake-time code ------------------------------------------------
{
  const js = B._distRuntimeJs;
  assert(js.length > 10, 'the runtime list is populated (' + js.length + ' files)');
  //ObjectLibrary.js is NOT on this list any more. It ships with the objects slice, for its
  //STATICS: ObjectInstancer calls occlusionOf/alphaOf to decide whether a canopy casts a
  //solid shadow or a leaf-shaped one, and that answer has to be the SAME definition the light
  //bake traced against. Its constructor (thumbnail renderer, GLTF import) never runs in a
  //build. The bans below are files whose top-level work is bake-only.
  for(const banned of ['LightBake.js', 'LightTileExport.js', 'WaterSolve.js', 'NavmeshBake.js',
                       'ErosionBake.js', 'SoundProbeBake.js']){
    assert(!js.some(f => f.endsWith(banned)), banned + ' is NOT shipped (bake-time only)');
  }
  assert(!js.some(f => f.indexOf('runtime/tools/') === 0), 'the authoring tool kernels are not shipped');
  assert(!js.some(f => f.indexOf('runtime/layers/') === 0), 'the layers/op-log stack is not shipped');
  //And the things the reader genuinely needs ARE there, in a workable order.
  for(const need of ['core/lights.js', 'runtime/streaming/PngDecode.js',
                     'runtime/streaming/LightReader.js', 'runtime/director/TerrainDirector.js']){
    assert(js.includes(need), need + ' is shipped');
  }
  assert(js.indexOf('runtime/streaming/PngDecode.js') < js.indexOf('runtime/streaming/WaterReader.js'),
    'PngDecode loads before WaterReader, which re-exports it');
  assert(js.indexOf('ALand.js') === 0, 'ALand.js is first — everything else assigns onto it');
  assert(js.indexOf('core/lights.js') < js.indexOf('runtime/streaming/LightReader.js'),
    'core/lights loads before LightReader, which samples probes through it');

  //THE SUN SELF-SHADOW IS COMPUTED, NOT DOWNLOADED. It used to arrive as a 55.6 MB
  //horizon.png; these four recompute the identical atlas from height tiles, so all four have
  //to ship and all four have to precede the director that calls them.
  const iDir = js.indexOf('runtime/director/TerrainDirector.js');
  for(const need of ['runtime/terrain/BakeInputAssembler.js', 'runtime/terrain/HorizonBake.js',
                     'runtime/terrain/HorizonShadow.js', 'runtime/terrain/HorizonRuntime.js']){
    assert(js.includes(need), need + ' is shipped (the client rebuilds the horizon atlas)');
    assert(js.indexOf(need) < iDir, need + ' loads before TerrainDirector, which calls it');
  }

  //COPIED BUT NOT TAGGED. A worker is fetched by URL into its own global scope; putting it in
  //RUNTIME_JS would run importScripts on the page, and leaving it out of the copy list
  //entirely fails SILENTLY — the shadow just never appears. So it lives on its own list, and
  //both halves of that are asserted here.
  const copy = B._distRuntimeCopy || [];
  assert(copy.includes('runtime/terrain/horizon-worker.js'), 'the horizon worker is copied into lib/');
  for(const rel of copy){
    assert(!js.includes(rel), rel + ' is NOT script-tagged (it is a worker)');
    assert(fs.existsSync(path.resolve(ROOT, 'src/js', rel)), rel + ' exists on disk');
    //Its imports must be RELATIVE or they cannot resolve in lib/ — the trap that makes
    //editor/src/insolation-worker.js unshippable.
    const src = fs.readFileSync(path.resolve(ROOT, 'src/js', rel), 'utf8');
    const abs = (src.match(/importScripts\(\s*['"]\/[^'"]*['"]/g) || []);
    assert(abs.length === 0, rel + ' importScripts relatively, never from an absolute /src path');
  }
}

//--- 6: index.html is self-contained ------------------------------------------------------------
{
  const html = B._distIndexHtml('my world', {lighting: true});
  assert(html.indexOf('./map.json') > 0, 'index.html points at the sibling map.json');
  assert(html.indexOf('./lib/ALand.js') > 0, 'index.html loads the runtime from ./lib');
  assert(/<a-avatar-slot><\/a-avatar-slot>/.test(html) && html.indexOf('./lib/runtime/primitives/a-avatar-slot.js') > 0,
    'every build has a seat for a visiting avatar (<a-avatar-slot>) and ships its primitive');
  assert(html.indexOf('../../src/js') < 0, 'no dev-tree paths leak into the build');
  assert(html.indexOf('/projects/') < 0, 'no dev-server mount paths leak into the build');
  //A-Frame is the one permitted remote; everything else must be local.
  const remotes = (html.match(/src="https?:\/\/[^"]+"/g) || []);
  assert(remotes.length === 1 && /aframe/.test(remotes[0]),
    'exactly one remote script (A-Frame); got ' + JSON.stringify(remotes));
  //A world name with markup in it must not break out of the title.
  const nasty = B._distIndexHtml('<script>x</script>', {});
  assert(nasty.indexOf('<title><script>') < 0, 'the world name is escaped into the title');

  //THE RUNTIME MUST CARRY THE BUILD ID, exactly like the tile URLs do. Without it lib/*.js
  //has no version in its URL, so a browser can serve a stale runtime against fresh tiles
  //forever and nothing reports it — the failure reads as "the fix didn't work", then later
  //as "it fixed itself".
  const stamped = B._distIndexHtml('w', {}, {bounds: {size: [512, 512]}}, 'buildxyz');
  assert(/src="\.\/lib\/ALand\.js\?b=buildxyz"/.test(stamped),
    'runtime scripts carry ?b=<buildId>');
  assert((stamped.match(/\?b=buildxyz/g) || []).length === B._distRuntimeScripts.length,
    'EVERY runtime script is stamped, not just the first');
  //And it must degrade cleanly when no buildId is supplied (the test/no-op path).
  assert(html.indexOf('./lib/ALand.js"') > 0, 'no buildId yields a bare, still-valid src');

  //PARITY WITH THE EDITOR (bridge.js mountScene). Each of these shipped missing once, and
  //each was invisible in the build log and obvious on screen.
  assert(/camera="near: 0\.3"/.test(html),
    'the camera sets near: 0.3 — A-Frame defaults to 0.005 m and the far field z-fights');
  assert(/fog="type: exponential/.test(html), 'the scene carries the editor\'s fog');
  assert(/background="color:/.test(html), 'the scene carries a background colour');

  //The camera spawns over the MIDDLE of the world, not at the corner, and at a height taken
  //from measured relief — never from the storage envelope.
  const big = B._distIndexHtml('w', {}, {bounds: {size: [4096, 4096], relief: [-42.15, 70.44],
                                                 verticalRange: [-200, 4000],
                                                 heightEncoding: [-200, 4000]}});
  const pos = /position="([-\d.]+) ([-\d.]+) ([-\d.]+)"/.exec(big);
  assert(pos && +pos[1] === 2048 && +pos[3] === 2048, 'spawn is centred on the world');
  assert(pos && +pos[2] > 70 && +pos[2] < 600,
    'spawn height sits above the relief, not above the 4000 m encoding envelope (got ' +
    (pos && pos[2]) + ')');

  //A world with no light bake has no measured relief; it must still spawn somewhere sane.
  const noRelief = B._distIndexHtml('w', {}, {bounds: {size: [4096, 4096], baseHeight: 12,
                                                      verticalRange: [-200, 4000]}});
  const p2 = /position="([-\d.]+) ([-\d.]+) ([-\d.]+)"/.exec(noRelief);
  assert(p2 && +p2[2] > 12 && +p2[2] < 600, 'no relief falls back to baseHeight, not to the envelope');

  //The LOD ladder must clear the world's far corner. A ladder that saturates INSIDE the
  //world leaves its outermost ring with no stage-2 morph band — the horizon pop.
  const bandsAttr = /lod-bands="([^"]+)"/.exec(big);
  assert(bandsAttr, 'the build states its LOD ladder rather than relying on the default');
  const bands = bandsAttr[1].split(',').map(Number);
  assert(bands.every((b, i) => i === 0 || b > bands[i - 1]), 'bands are strictly ascending');
  assert(bands[bands.length - 1] >= Math.sqrt(4096 * 4096 * 2),
    'the last band clears the world diagonal (' + bands[bands.length - 1] + ' vs 5793)');
}

//--- 6b: terms + credits reach the loading screen -----------------------------------------------
//Credits are grouped by who + where (a split pack is ONE line), drop assets with nothing to
//credit, and refuse links a visitor can't follow. Terms/agree/credits ride presentation AND the
//index.html mount, and an `agree` without terms is meaningless so it never ships.
{
  const side = {
    objects: {assets: [
      {name: 'Oak A', config: {credit: {author: 'Leafy', url: 'https://fab.com/x', license: 'fab'}}},
      {name: 'Oak B', config: {credit: {author: 'Leafy', url: 'https://fab.com/x', license: 'fab'}}},
      {name: 'Crate', config: {credit: {license: 'own'}}},          //nothing to credit
      {name: 'Rock',  config: {credit: {author: 'Stony', url: 'javascript:alert(1)'}}},
      {name: 'Bare',  config: {}}
    ]},
    sounds: {assets: [{name: 'Birds', config: {credit: {author: 'Leafy', url: 'https://fab.com/x', license: 'fab'}}}]}
  };
  const map = {materials: [{name: 'Moss', credit: {author: 'Polyhaven', license: 'cc0'}},
                           {name: 'Bark', credit: {authors: ['Ana', ' Ben '], license: ' CC BY 4.0 '}},
                           {name: 'Twig', credit: {authors: ['Ana', 'Ben'], license: 'CC BY 4.0'}}]};
  const c = B.creditsFor(side, map);
  assert(c.length === 4 && JSON.stringify(c[3].items) === '["Bark","Twig"]' && c[3].authors.join() === 'Ana,Ben' &&
    c[3].license === 'CC BY 4.0', 'several authors group as one line; names and licence trimmed');
  c.pop();
  assert(c.length === 3, 'three credit lines (got ' + JSON.stringify(c) + ')');
  assert(JSON.stringify(c[0].items) === '["Oak A","Oak B","Birds"]' && c[0].kinds.join() === 'objects,sounds',
    'one author + source + licence is ONE line, across kinds');
  assert(c[1].authors[0] === 'Stony' && c[1].url === undefined, 'a non-http link is dropped, the author kept');
  assert(c[2].items[0] === 'Moss' && c[2].license === 'cc0', 'terrain materials are credited too');

  //What the sheet pictures and plays: models by id, materials by name, cookies and sounds by file.
  const pv = B.creditsFor({
    objects: {assets: [{id: 'obj-1', name: 'Oak', config: {credit: {author: 'L'}}}]},
    sounds:  {assets: [{id: 's1', name: 'Birds', file: 'birds.wav', config: {credit: {author: 'L'}}}]},
    cookies: {assets: [{id: 'c1', name: 'Leaves', file: 'leaves.png', config: {credit: {author: 'L'}}}]}
  }, {materials: [{name: 'Moss', credit: {author: 'L'}}]})[0].previews;
  assert(JSON.stringify(pv) === JSON.stringify([
    {kind: 'objects', name: 'Oak', id: 'obj-1'}, {kind: 'sounds', name: 'Birds', url: 'sounds/birds.wav'},
    {kind: 'cookies', name: 'Leaves', url: 'cookies/leaves.png'}, {kind: 'materials', name: 'Moss'}]),
    'a credit line carries a preview per asset (got ' + JSON.stringify(pv) + ')');

  const saved = B.legal;
  B.legal = () => ({terms: 'Be kind.\n\nDo not rip.', agree: true, credits: true});
  let d = B.distMapJson(syntheticMap(), 'b1', c);
  assert(d.presentation.terms === 'Be kind.\n\nDo not rip.' && d.presentation.agree === true, 'terms + agree ship in presentation');
  assert(d.presentation.credits && d.presentation.credits.length === 3, 'credits ship in presentation');
  assert(ALand.core.validateMap(d).errors.length === 0, 'the map still validates with them');
  const html = B._distIndexHtml('W', {}, syntheticMap(), 'b1', c);
  const args = JSON.parse(html.match(/ALand\.loading\.mount\((.*)\);<\/script>/)[1]);
  assert(args.terms === 'Be kind.\n\nDo not rip.' && args.agree === true && args.credits.length === 3,
    'index.html mounts the loader with terms, agree and credits');

  B.legal = () => ({terms: '', agree: false, credits: true,
                    extra: [{what: 'Music', author: 'Sam', url: 'https://sam.example'}, {what: '', author: 'Alex', url: 'ftp://x'}]});
  d = B.distMapJson(syntheticMap(), 'b1', c);
  const ex = d.presentation.credits.slice(3);
  assert(d.presentation.credits.length === 5 && ex[0].items[0] === 'Music' && ex[0].url === 'https://sam.example',
    'hand-written lines follow the asset credits');
  assert(ex[1].author === 'Alex' && ex[1].items.length === 0 && ex[1].url === undefined,
    'a name-only line ships, its non-http link does not');

  B.legal = () => ({terms: '', agree: true, credits: false, extra: [{what: 'Music', author: 'Sam'}]});
  d = B.distMapJson(syntheticMap(), 'b1', c);
  assert(!('agree' in d.presentation) && !('terms' in d.presentation) && !('credits' in d.presentation) &&
    !('builtWith' in d.presentation),
    'no terms → no agree gate; credits off → no credits');
  B.legal = saved;

  //The "supports a-loveable-avatar" badge: OFF unless the project asks for it (a promise to
  //visitors is never made by default), and then on the curtain and in presentation alike.
  const savedV = B.visitors;
  B.visitors = undefined;
  d = B.distMapJson(syntheticMap(), 'b1', c);
  assert(!('avatarBadge' in d.presentation), 'no visitors setting → no avatar badge');
  B.visitors = () => ({badge: false});
  d = B.distMapJson(syntheticMap(), 'b1', c);
  let mount = JSON.parse(B._distIndexHtml('W', {}, syntheticMap(), 'b1', c).match(/ALand\.loading\.mount\((.*)\);<\/script>/)[1]);
  assert(!('avatarBadge' in d.presentation) && !('avatarBadge' in mount), 'badge off → neither the curtain nor presentation mention it');
  B.visitors = () => ({badge: true});
  d = B.distMapJson(syntheticMap(), 'b1', c);
  mount = JSON.parse(B._distIndexHtml('W', {}, syntheticMap(), 'b1', c).match(/ALand\.loading\.mount\((.*)\);<\/script>/)[1]);
  assert(/^supports a-loveable-avatar v\d+\.\d+\.\d+$/.test(d.presentation.avatarBadge) && mount.avatarBadge === d.presentation.avatarBadge,
    'badge on → "supports a-loveable-avatar vX.Y.Z" on the curtain and in presentation');
  assert(ALand.core.validateMap(d).errors.length === 0, 'the map still validates with the badge');
  B.legal = () => ({terms: '', agree: false, credits: true, extra: []});
  const built = () => B.distMapJson(syntheticMap(), 'b1', []).presentation.builtWith.map(b => b.name).join();
  assert(built() === 'a-faraway-land,a-water,echo-engine,A-Starry-Sky,a-loveable-avatar', 'credits link each project, the avatar with its badge on');
  B.visitors = () => ({badge: false});
  assert(built() === 'a-faraway-land,a-water,echo-engine,A-Starry-Sky', '...and without it, not the avatar');
  B.legal = saved;
  B.visitors = savedV;
}

//--- 7. THE JOB POOL RUNS EVERY JOB EXACTLY ONCE --------------------------------------------
//A regression test for a bug that shipped silently: `var job` inside the dispatch while-loop
//is function-scoped, so the whole first batch of CONCURRENCY jobs closed over the SAME
//binding and copied jobs[n-1] n times. Exactly CONCURRENCY-1 files vanished from every phase
//of every build — and nothing noticed, because the duplicate copies all succeeded, `failed`
//stayed empty and `done` still reached jobs.length. A real build shipped a world whose first
//tiles 404'd and whose first material had no textures, with a ledger claiming missing: 0.
//
//So the assertion is deliberately about IDENTITY, not counts: which jobs actually ran.
{
  const N = B._distConcurrency;
  assert(typeof B._pool === 'function', 'the pool is exposed for testing');
  assert(N > 1, 'CONCURRENCY is > 1 (a pool of 1 could never have shown the bug)');

  const runOne = (total) => {
    const jobs = [];
    for(let k = 0; k < total; k++) jobs.push('job' + k);
    const seen = [];
    return B._pool(jobs, N, (j) => { seen.push(j); return Promise.resolve(); })
      .then((res) => ({jobs, seen, res}));
  };

  //Sizes that straddle the batch boundary: fewer than, exactly, and several times CONCURRENCY.
  const sizes = [1, N - 1, N, N + 1, N * 3 + 2, 50];
  let chain = Promise.resolve();
  sizes.forEach((total) => {
    chain = chain.then(() => runOne(total)).then(({jobs, seen, res}) => {
      const sortKey = (a) => Number(a.slice(3));
      const ran = seen.slice().sort((a, b) => sortKey(a) - sortKey(b));
      assert(seen.length === total,
        'pool(' + total + '): ran ' + seen.length + ' jobs, expected ' + total);
      assert(new Set(seen).size === total,
        'pool(' + total + '): every job ran exactly ONCE (no duplicates) — got ' +
        new Set(seen).size + ' distinct');
      assert(JSON.stringify(ran) === JSON.stringify(jobs),
        'pool(' + total + '): the jobs that ran ARE the jobs that were planned');
      assert(res.done === total && res.failed.length === 0,
        'pool(' + total + '): ledger agrees — done ' + res.done + ', failed ' + res.failed.length);
    });
  });

  //A failing job must be REPORTED, not swallowed — the other half of what hid the bug.
  chain = chain.then(() => B._pool(['a', 'b', 'c'], N,
      (j) => j === 'b' ? Promise.reject(new Error('boom')) : Promise.resolve()))
    .then((res) => {
      assert(res.failed.length === 1 && res.failed[0].job === 'b',
        'a rejected job is captured in `failed`, naming the job');
      assert(res.done === 3, '...and the pool still completes the rest');
    });

  //--- 7b. THE SHIPPED RUNTIME MUST BE SELF-SUFFICIENT --------------------------------------
  //RUNTIME_JS is a hand-maintained list, and the compiler only COPIES files — it never loads
  //one, so a missing entry cannot fail the build. It fails the world instead, in the browser,
  //at whatever moment the absent symbol is first touched.
  //
  //`core/world-authority.js` was missing. TerrainDirector's constructor does
  //`new ALand.core.WorldAuthority()` with no guard, so EVERY dist build ever produced threw
  //"ALand.core.WorldAuthority is not a constructor" before a single tile streamed, while the
  //ledger reported a clean build with missing: 0.
  //
  //So: resolve the list against itself. For every `ALand.x.y` the shipped files USE, either a
  //shipped file defines it, or it is optional — and "optional" has to mean guarded, which the
  //check verifies by requiring the use site to test the symbol before touching it. That last
  //rule is what keeps SplatGPU/BrushEngine/RouteMeshBuilder (deliberately editor-only) from
  //having to be shipped, without letting a genuine unguarded hole hide among them.
  {
    const stripJs = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
      .replace(/'(?:\\.|[^'\\])*'/g, "''").replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/`(?:\\.|[^`\\])*`/g, '``');
    const SRC = path.resolve(ROOT, 'src/js');
    const shipped = B._distRuntimeJs;
    const DEFN = /ALand(?:\.[A-Za-z0-9_$]+)+\s*=(?!=)/g;
    const USES = /ALand(?:\.[A-Za-z0-9_$]+)+/g;

    const defined = new Set();
    const bodies = new Map();
    for(const rel of shipped){
      const p = path.join(SRC, rel);
      if(!fs.existsSync(p)) { assert(false, 'RUNTIME_JS names a file that exists: ' + rel); continue; }
      const s = stripJs(fs.readFileSync(p, 'utf8'));
      bodies.set(rel, s);
      for(const d of s.match(DEFN) || []) defined.add(d.replace(/\s*=$/, ''));
    }
    assert(bodies.size === shipped.length, 'every file in RUNTIME_JS exists on disk');

    //Every ALand.* symbol the whole source tree defines, so a hole can name its provider.
    const provider = new Map();
    (function walk(d){
      for(const e of fs.readdirSync(d, {withFileTypes: true})){
        const p = path.join(d, e.name);
        if(e.isDirectory()) walk(p);
        else if(e.name.endsWith('.js')){
          const s = stripJs(fs.readFileSync(p, 'utf8'));
          for(const m of s.match(DEFN) || []) provider.set(m.replace(/\s*=$/, ''), path.relative(SRC, p));
        }
      }
    })(SRC);

    //A use is GUARDED when the same file tests the symbol (or its parent) for truthiness
    //before constructing/calling it — `if(!X) return`, `X && X.y`, `var V = X; if(V && ...)`.
    //Approximated by "the symbol, or a prefix of it, appears in a boolean position".
    const guarded = (body, sym) => {
      const parts = sym.split('.');
      for(let i = parts.length; i >= 3; i--){
        const s = parts.slice(0, i).join('.').replace(/[.$]/g, '\\$&');
        if(new RegExp('!\\s*' + s + '\\b').test(body)) return true;         // if(!X)
        if(new RegExp(s + '\\s*&&').test(body)) return true;                // X && X.y
        if(new RegExp('=\\s*' + s + '\\s*;')  .test(body)) return true;     // var V = X;  (then V is tested)
      }
      return false;
    };

    //UNREACHABLE, not guarded. A handful of symbols sit inside functions that no shipped file
    //ever calls — authoring entry points that happen to live in a shipped file. The reference
    //is dead code in a dist build, so the provider does not need to ship.
    //
    //This is a claim, not an excuse, so each entry names the enclosing function and the check
    //below PROVES it: if any shipped file ever starts calling that function, the symbol
    //becomes genuinely reachable and this list stops covering it.
    //`chain` is the call path from the symbol out to a public entry point, innermost first.
    //`home` is the file the chain lives in. Two conditions make the claim true, and both are
    //checked: no shipped file OUTSIDE home touches any link, and the OUTERMOST link is called
    //by nothing shipped at all — including home itself.
    //ObjectLibrary.alphaOf USED to sit here, excused because dist instantiated no objects.
    //It ships now — the objects slice put ObjectLibrary.js in RUNTIME_JS for its statics
    //(occlusionOf/alphaOf, which ObjectInstancer needs to tell a solid canopy from a
    //leaf-shaped one). Removing the entry rather than rewording it is the point: the moment
    //the file ships, the resolver proves the symbol instead of this list asserting it.
    const UNREACHABLE = [
      {use: 'ALand.runtime.tools.BrushEngine',
       home: 'runtime/director/TerrainDirector.js', chain: ['getBrushEngine', 'paintStroke'],
       why: 'getBrushEngine is reached only from paintStroke, the editor brush entry point; ' +
            'nothing the runtime does applies a stroke'}
    ];
    for(const u of UNREACHABLE){
      const calls = (body, fn) => new RegExp('[.\\b]' + fn + '\\s*\\(').test(body);
      const foreign = [...bodies].filter(([rel, b]) =>
        rel !== u.home && u.chain.some(fn => calls(b, fn))).map(c => c[0]);
      assert(foreign.length === 0,
        u.chain.join('←') + ' stays confined to ' + u.home + ', so ' + u.use +
        ' need not ship — ' + u.why +
        (foreign.length ? ' (NOW ALSO CALLED BY: ' + foreign.join(', ') + ')' : ''));

      const outer = u.chain[u.chain.length - 1];
      const reached = [...bodies].filter(([, b]) => calls(b, outer)).map(c => c[0]);
      assert(reached.length === 0,
        'nothing in the shipped runtime calls ' + outer + '(), which is what makes ' + u.use +
        ' dead code in a dist build' +
        (reached.length ? ' (CALLED BY: ' + reached.join(', ') + ')' : ''));
    }
    const excused = new Set(UNREACHABLE.map(u => u.use));

    const holes = [];
    for(const [rel, body] of bodies){
      for(const use of new Set(body.match(USES) || [])){
        if(defined.has(use) || excused.has(use)) continue;
        //A namespace prefix of something defined (ALand.core, ALand.runtime.shading) is fine.
        let isPrefix = false;
        for(const d of defined) if(d.startsWith(use + '.')) { isPrefix = true; break; }
        if(isPrefix) continue;
        const from = provider.get(use);
        if(!from || shipped.includes(from)) continue;   //not a file-level gap
        if(guarded(body, use)) continue;                //optional by construction
        holes.push({use, from, rel});
      }
    }
    assert(holes.length === 0,
      'the shipped runtime resolves every symbol it uses UNGUARDED — missing: ' +
      holes.map(h => h.use + ' (needs ' + h.from + ', used unguarded by ' + h.rel + ')').join('; '));

    //And the specific regression, named, so the reason survives a refactor of the check above.
    assert(shipped.includes('core/world-authority.js'),
      'core/world-authority.js ships — TerrainDirector\'s constructor calls it unguarded');
  }

  //--- 8. THE COMPILE BAKES FIRST, AND THE ORDER IS THE WHOLE POINT ------------------------
  //The compiler only COPIES: it enumerates tiles from each exporter's `wrote` index and reads
  //the lighting/water/physics blocks straight out of map.json. So a project whose authoring
  //still lives in the op log compiles perfectly and ships the flat scaffold, and one whose
  //lights were baked in memory but never exported compiles to unlit terrain. Both are silent.
  //
  //ALandEditor.bake now runs as a prelude. Two things have to be true and only one is obvious:
  //
  //  ORDER \u2014 the bake must finish before planFiles reads map.json, or the plan describes the
  //  pre-bake world and the prelude buys nothing.
  //
  //  SOURCE \u2014 the plan must read map.json back FROM DISK. This is the subtle one, and the
  //  first version of this feature got it wrong. exportLightTiles/Water/Navmesh each fetch
  //  map.json, add their block, and POST it back; NONE of them touch the in-memory
  //  director.mapJson. So a bake that exported 682 lighting files still leaves
  //  director.mapJson with no `lighting` key, and a compile that plans from memory ships
  //  unlit terrain while the console reports a successful export. Observed exactly that.
  //
  //So the fake bake below writes ONLY to the fake disk, never to director.mapJson \u2014 if the
  //compiler ever drifts back to the in-memory object, (a) fails.
  chain = chain.then(() => {
    const calls = [];
    const realFetch = global.fetch;
    //A fake project disk. Everything not explicitly placed here 404s, so nothing is copied
    //and no FileReader is needed; planFiles still runs and the misses land in ledger.missing,
    //which is irrelevant to the questions being asked here.
    let disk = {};
    global.fetch = (url) => {
      calls.push('fetch:' + url);
      const key = String(url).replace('/projects/w/', '');
      if(Object.prototype.hasOwnProperty.call(disk, key)){
        return Promise.resolve({ok: true, status: 200, json: () => Promise.resolve(disk[key])});
      }
      return Promise.resolve({ok: false, status: 404});
    };
    B._postFile = (p, b64) => { calls.push('write:' + p); return Promise.resolve(true); };
    B._jsonToBase64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');
    B.writeMapJson = (d) => { calls.push('flush'); disk['map.json'] = d.mapJson; return Promise.resolve(true); };

    const runCompile = (opts, bakeImpl, report) => {
      calls.length = 0;
      const map = syntheticMap();
      delete map.lighting;                      //pre-bake: no lighting block anywhere
      disk = {};
      B.director = {mapJson: map, materialExtensions: null};
      B._manifest = {name: 'w'};
      B._bakeReport = report || {steps: [], failed: 0};
      B.bake = (d) => { calls.push('bake'); return bakeImpl(d, disk); };
      return B.compile(B.director, opts).then((led) => ({led, calls: calls.slice(), map, disk}));
    };

    //(a) the happy path: the bake writes a lighting block TO DISK, and the plan sees it.
    return runCompile({}, (d, disk) => {
      //Deferred a turn, so a compile that planned synchronously would miss it. And written
      //the way the real exporters write \u2014 disk only, never director.mapJson.
      return new Promise((res) => setTimeout(() => {
        disk['map.json'] = Object.assign({}, disk['map.json'], {lighting: {probes: null}});
        res(7);
      }, 0));
    }, {steps: [{name: 'lighting', status: 'exported', files: 3}], failed: 0})
      .then(({led, calls, map}) => {
        assert(calls[0] === 'flush', 'the in-memory map is flushed to disk BEFORE the bake');
        assert(calls[1] === 'bake', '...then the bake runs, before anything is copied');
        assert(calls.indexOf('bake') < calls.findIndex(c => c.indexOf('fetch:/projects/w/objects.json') === 0),
          '...and before the sidecars are read');
        assert(map.lighting === undefined,
          'the fake bake left director.mapJson alone, like the real exporters do');
        assert(led.features.lighting === true,
          'the plan reads map.json back FROM DISK, so the exported lighting IS in the build');
        assert(led.bake && led.bake.status === 'ok' && led.bake.tiles === 7,
          'the ledger records the bake: status ok, 7 tiles');
        assert((led.bake.steps || []).length === 1 && led.bake.steps[0].name === 'lighting',
          '...and carries the per-subsystem census from B._bakeReport');
      })
      //(b) a bake that REJECTS must not abort the build \u2014 a stale dist beats no dist \u2014 but it
      //must be recorded, because "missing lighting" and "the bake died" look identical later.
      .then(() => runCompile({}, () => Promise.reject(new Error('B is not defined'))))
      .then(({led}) => {
        assert(led && led.total >= 0, 'a failed bake still produces a build');
        assert(led.bake.status === 'failed', '...recorded as failed in dist.json');
        assert(/B is not defined/.test(led.bake.error || ''), '...naming the error');
        assert(led.features.lighting === false, '...and the build honestly reports no lighting');
      })
      //(c) a subsystem that failed inside an otherwise-fine bake reads as `partial`.
      .then(() => runCompile({}, () => Promise.resolve(3),
        {steps: [{name: 'water', status: 'failed', files: 0}], failed: 1}))
      .then(({led}) => {
        assert(led.bake.status === 'partial', 'one failed subsystem makes the prelude `partial`');
        assert(led.bake.failed === 1, '...counting the failures');
      })
      //(d) opt out: bake:false skips the prelude entirely and says so.
      .then(() => runCompile({bake: false}, () => { throw new Error('must not run'); }))
      .then(({led, calls}) => {
        assert(calls.indexOf('bake') < 0, 'bake:false does not bake');
        assert(led.bake.status === 'skipped', '...and the ledger says skipped, not ok');
      })
      //(e) the progress callback names the bake, so the modal is not a stuck 0%.
      .then(() => {
        const phases = [];
        return runCompile({onProgress: (d, t, ph) => phases.push(ph)}, () => Promise.resolve(1))
          .then(() => assert(phases[0] === 'baking\u2026',
            'onProgress reports the bake as its first phase (got ' + JSON.stringify(phases[0]) + ')'));
      })
      .then(() => { global.fetch = realFetch; }, (e) => { global.fetch = realFetch; throw e; });
  });

  //--- 9: the objects slice — a build must actually CARRY the placed objects -----------------
  //
  //dist/ ships answers, not history (this file's header). For objects that means the compiler
  //folds each layer's op log ONCE and writes the instance list, because the alternative is
  //shipping layers.json and replaying the whole authoring stack in every viewer.
  //
  //Guarded because the failure is invisible from the compiler: it copies GLBs whether or not
  //anything places them, so a build can carry 42 assets, report a clean census, and render an
  //empty world — which is exactly what every build did before this slice.
  {
    //A layer store shaped like the real one: serialize() hands back the flat layer array, and
    //ObjectCompositor.fold replays the op log. Both are the genuine article — the compositor
    //below is the shipped module, loaded from src, not a stand-in.
    const compositorSrc = fs.readFileSync(
      path.resolve(ROOT, 'src/js/runtime/layers/ObjectCompositor.js'), 'utf8');
    ALand.runtime = ALand.runtime || {};
    ALand.runtime.layers = ALand.runtime.layers || {};
    new Function('ALand', compositorSrc)(ALand);

    const place = (id, insts) => ({kind: 'place', payload: {instances: insts}});
    const inst = (id, assetId) => ({id, assetId, x: 1, z: 2, scale: 1, rotationY: 0});

    //getState() hands back the LIVE layers (opLog is an OpLog object with .ops);
    //serialize() hands back the SERIALIZED ones (opLog is a bare array). Both are modelled
    //here because confusing them is what broke the first real compile.
    const liveLayers = [
        {id: 'L1', kind: 'objects', name: 'Trees', visible: true,
         opLog: {ops: [place('a', [inst('i1', 'obj-2'), inst('i2', 'obj-2')]),
                       place('b', [inst('i3', 'obj-9')]),
                       {kind: 'erase', payload: {removedIds: ['i2']}}]}},
        {id: 'L2', kind: 'objects', name: 'Hidden', visible: false,
         opLog: {ops: [place('c', [inst('i4', 'obj-2')])]}},
        {id: 'L3', kind: 'objects', name: 'Empty', visible: true, opLog: {ops: []}},
        {id: 'L4', kind: 'terrain', name: 'Ground', opLog: {ops: []}}
    ];
    //serializeLayer's shape: the same layers with opLog flattened to a bare array.
    const serializedLayers = liveLayers.map(l => Object.assign({}, l, {opLog: l.opLog.ops}));
    B.layers = {
      getState: () => ({layers: liveLayers}),
      serialize: () => ({layers: serializedLayers})
    };

    const side = {objects: {assets: [
      {id: 'obj-2', name: 'oak',     file: 'obj-2.glb', config: {upAxis: 'z'}, size: {x: 1, y: 2, z: 1}},
      {id: 'obj-9', name: 'boulder', file: 'obj-9.glb', config: {}},
      {id: 'obj-77', name: 'unused', file: 'obj-77.glb', config: {}}
    ]}};

    const doc = B._objectSceneJson(side);
    assert(!!doc, 'a project with placed objects produces an objects.json');
    assert(doc.kind === 'aland-objects-scene',
      "...tagged distinctly from the AUTHORING objects.json, which shares the filename and " +
      'has an entirely different shape');

    //THE FOLD, not the cache. `erase` must have removed i2 — reading layer.objects.instances
    //instead would have exported whatever the last recompute happened to leave there.
    const L1 = doc.layers.find(l => l.id === 'L1');
    assert(L1 && L1.instances.length === 2,
      'the op log is FOLDED — place+place+erase leaves 2 instances, not 3 (got ' +
      (L1 ? L1.instances.length : 'no layer') + ')');
    assert(L1 && !L1.instances.some(i => i.id === 'i2'), '...and the erased one is the one gone');

    //A FOLDER'S COLLISION RULE has to survive into the build, which has no folders: compile
    //bakes it into config.collides for every asset that follows its folder — and only those.
    const sideF = {objects: {folders: [{id: 'f1', name: 'Grass', collision: 'phantom'}],
      assets: [
        {id: 'obj-2', name: 'tuft', file: 'obj-2.glb', folder: 'f1', config: {}},
        {id: 'obj-9', name: 'rock', file: 'obj-9.glb', folder: 'f1', config: {collides: 'solid'}}
      ]}};
    const docF = B._objectSceneJson(sideF);
    const tuft = docF.assets.find(a => a.id === 'obj-2'), rock = docF.assets.find(a => a.id === 'obj-9');
    assert(tuft && tuft.config.collides === 'phantom', "an asset following a Phantom folder ships as phantom");
    assert(rock && rock.config.collides === 'solid', "an asset's own pick beats its folder's");
    assert(sideF.objects.assets[0].config.collides === undefined, "...without writing into the AUTHORING config");

    //A hidden layer still ships, flagged. Hiding is an authoring state; a viewer that wants
    //it back should not need a recompile.
    const L2 = doc.layers.find(l => l.id === 'L2');
    assert(!!L2 && L2.visible === false, 'a hidden objects layer ships with visible:false');
    assert(!doc.layers.some(l => l.id === 'L3'), 'an empty layer is omitted entirely');
    assert(!doc.layers.some(l => l.id === 'L4'), 'a terrain layer is not an objects layer');

    //Assets: only what is placed, and named where the file LANDS — planFiles remaps
    //objects/<id>.glb to objects/<id>/lod0.glb, so a manifest naming the authoring path
    //would 404 every model in the build.
    const ids = doc.assets.map(a => a.id).sort();
    assert(ids.join(',') === 'obj-2,obj-9',
      'only REFERENCED assets are named — the unplaced import is not downloaded (got ' +
      ids.join(',') + ')');
    const oak = doc.assets.find(a => a.id === 'obj-2');
    assert(oak.url === 'objects/obj-2/lod0.glb',
      'the asset url is the DIST layout objects/<id>/lod0.glb, matching planFiles\' remap — ' +
      'the authoring path objects/<id>.glb would 404 (got ' + oak.url + ')');
    const remap = B._planFiles(syntheticMap(), side).find(p => p.name === 'objects').remap;
    assert(Object.values(remap).includes(oak.url),
      '...and that is literally a destination planFiles produces, not a second guess at it');
    assert(oak.config && oak.config.upAxis === 'z',
      "the asset's config rides along — up-axis, conform, wind and cutout all decide how an " +
      'instance looks, so a build without it renders the model differently than the editor did');

    assert(doc.counts.instances === 3 && doc.counts.layers === 2 && doc.counts.assets === 2,
      'the census counts what was written (got ' + JSON.stringify(doc.counts) + ')');

    //No placements anywhere → no file, and features.objects stays false. "This project has
    //objects" and "this build renders objects" are different claims.
    //THE SHAPE TRAP, as a regression test. A store exposing only serialize() must still
    //produce the same manifest: fold() takes an op log in either form, and the failure it
    //replaces was a hard throw mid-compile ("can't access property length, ops is undefined"),
    //not a quiet wrong answer.
    B.layers = {serialize: () => ({layers: serializedLayers})};
    //try/catch because the real failure was a THROW mid-compile, not a wrong answer — and a
    //crashed test file reports nothing at all, including the checks after it.
    let fromSerialized = null, threw = null;
    try { fromSerialized = B._objectSceneJson(side); } catch(e){ threw = e; }
    assert(!threw, 'folding a serialized layer does not THROW' +
      (threw ? ' — ' + threw.message : ''));
    assert(!threw && !!fromSerialized && JSON.stringify(fromSerialized) === JSON.stringify(doc),
      'a SERIALIZED layer (opLog as a bare array) folds identically to a live one — the two ' +
      'shapes of an op log must not produce two different builds');

    B.layers = {getState: () => ({layers: [
      {id: 'L9', kind: 'objects', name: 'Empty', visible: true, opLog: {ops: []}}]})};
    assert(B._objectSceneJson(side) === null,
      'a project whose object layers are all empty writes NO objects.json');
    B.layers = {getState: () => ({layers: [
      {id: 'L8', kind: 'objects', name: 'NoLog', visible: true}]})};
    assert(B._objectSceneJson(side) === null,
      '...and a layer with no op log at all is skipped, not thrown on');

    //And the runtime half: the reader must resolve against map.json's directory, because a
    //build is relocatable — green-field-test serves it from assets/dist/ under a page at /.
    const scene = fs.readFileSync(
      path.resolve(ROOT, 'src/js/runtime/objects/ObjectScene.js'), 'utf8');
    assert(/_siblingOf\s*\(\s*mapUrl/.test(scene),
      'ObjectScene resolves objects.json as a SIBLING of the map url, not of the page');
    assert(/if\s*\(!r\.ok\)\s*return null/.test(scene),
      '...and treats a missing manifest as "no objects", not an error — most worlds have none');
    const rt = B._distRuntimeJs;
    const iObj = rt.indexOf('runtime/objects/ObjectInstancer.js');
    const iLib = rt.indexOf('runtime/objects/ObjectLibrary.js');
    const iScn = rt.indexOf('runtime/objects/ObjectScene.js');
    assert(iObj > -1 && iLib > -1 && iScn > -1, 'the objects runtime ships');
    assert(iScn > iObj && iScn > iLib,
      'ObjectScene loads AFTER the instancer and library it constructs and reads');
    assert(rt.indexOf('runtime/components/land-terrain.js') > iScn,
      '...and land-terrain, which calls it, loads after that');
    const lt = fs.readFileSync(
      path.resolve(ROOT, 'src/js/runtime/components/land-terrain.js'), 'utf8');
    assert(/ObjectScene\s*&&\s*!\s*self\.director\._objectInstancer/.test(lt),
      'land-terrain skips the load when an instancer already exists — that is the EDITOR, ' +
      'where layer-bridge owns it and a second one would double every tree');
  }

  //--- 9. ROUTES: does a build carry its roads? ----------------------------------------------
  //A road that compiled to nothing is what this section exists for. Its paint (a texture op)
  //and its cut (a terrain op) bake into the tile pyramids and always shipped; the MESH was
  //live-rendered by the editor alone, so a build showed road-coloured carved ground with
  //nothing standing on it. Four gaps, checked here in the order they bite.
  {
    //PathSolve is what the fold packs solves with, so it has to be in the namespace compile.js
    //reads — the same one the objects fold already borrowed ObjectCompositor from. Layer.js
    //comes along because it owns PLACEMENT_KINDS, and that list is how ObjectCompositor knows
    //to cache a paths layer's route defs onto layer.paths (an objects layer needs no such
    //lookup — it caches onto layer.objects by name).
    ALand.runtime.terrain = ALand.runtime.terrain || {};
    ['src/js/core/curve.js', 'src/js/runtime/terrain/PathSolve.js',
     'src/js/runtime/layers/OpLog.js', 'src/js/runtime/layers/LayerMask.js',
     'src/js/runtime/layers/Layer.js']
      .forEach(f => new Function('ALand', fs.readFileSync(path.resolve(ROOT, f), 'utf8'))(ALand));
    const PS = ALand.runtime.terrain.PathSolve;
    assert(!!(ALand.runtime.layers.PLACEMENT_KINDS || []).includes('paths'),
      "'paths' is a placement kind — that is what makes the fold cache route defs at all");

    const pathOp = def => ({kind: 'path', payload: def});
    const def = (id, params) => ({
      pathId: id, curve: 'curve', seed: 7, params: params || {},
      points: [{x: 0, y: 0, z: 0}, {x: 30, y: 0, z: 40}, {x: 70, y: 0, z: 55}]
    });
    //A paths layer needs its kind-named placement payload for the fold to cache the defs onto
    //(ObjectCompositor writes layer.paths.paths) — that is what Layer.normalizePlacement makes.
    const pathsLayer = (id, ops, visible) => ({id, kind: 'paths', name: id, visible: visible !== false,
                                               paths: {}, opLog: {ops}});

    //The editor's live solve cache + kit walk, which the compiler reads rather than
    //re-deriving. Stubbed with the REAL solver over analytic ground, so what the fold packs is
    //a genuine solve.
    B._ensureRouteSolve = d => ({solve: PS.solve({
      points: d.points, curve: d.curve,
      sampleHeight: (x, z) => 10 + 0.08 * z,
      params: d.params
    })});
    B._routePlacements = (d) => d.params.kitId
      ? [{assetId: 'kit-deck', s: 3, scaleZ: 1}, {assetId: 'kit-deck', s: 9, scaleZ: 1}]
      : null;

    const side = {objects: {assets: [
      {id: 'obj-2', name: 'oak', file: 'obj-2.glb', config: {}},
      {id: 'kit-deck', name: 'deck', file: 'kit-deck.glb', config: {upAxis: 'z'}},
      {id: 'obj-77', name: 'unused', file: 'obj-77.glb', config: {}}
    ]}};

    B.layers = {getState: () => ({layers: [
      pathsLayer('P1', [pathOp(def('r1', {materialId: 'asphalt', widthM: 5, kitId: 'k1'}))]),
      pathsLayer('P2', [pathOp(def('r2', {materialId: 'gravel'}))], false),
      {id: 'T1', kind: 'terrain', name: 'Ground', opLog: {ops: []}}
    ]})};

    const doc = B._objectSceneJson(side);
    assert(!!doc, 'a project with ROUTES AND NO PLACED OBJECTS still writes an objects.json — ' +
      'a world of paths is a real world, and requiring instances skipped it entirely');
    assert(!!doc && doc.routes && doc.routes.length === 2,
      'both routes are folded, hidden layer included (got ' +
      (doc && doc.routes ? doc.routes.length : 'none') + ')');

    const r1 = doc.routes.find(r => r.pathId === 'r1');
    assert(!!r1 && r1.layerId === 'P1' && r1.visible === true, 'a route names its layer');
    const r2 = doc.routes.find(r => r.pathId === 'r2');
    assert(!!r2 && r2.visible === false,
      'a hidden paths layer ships flagged, exactly as a hidden objects layer does');

    //THE SOLVE, not the control points. This is the load-bearing one: a build's terrain is
    //already carved to the roadbed, so re-solving there would stack a second carve on the
    //first and sink the road a little further every time.
    assert(!!r1.solve && r1.solve.n > 2 && Array.isArray(r1.solve.y),
      'the packed SOLVE ships (' + (r1.solve ? r1.solve.n : 0) + ' samples) — not the points ' +
      'for the viewer to re-solve, which is the one thing a build must never do');
    assert(!!PS.unpackSolve(r1.solve),
      '...in the shape the runtime unpacks (RouteScene feeds this straight to unpackSolve)');
    assert(r1.params && r1.params.materialId === 'asphalt',
      "the route's params ride along — materialId is which texture the strip wears");

    //THE PLACEMENTS, resolved. Otherwise the build would have to ship the path KITS (an
    //authoring library that lives in the authoring objects.json and never ships) and re-run
    //the seeded walk for an answer the compiler already had.
    assert(r1.placements && r1.placements.length === 2,
      'the kit walk is resolved at build time and shipped as placements');
    assert(!r2.placements || !r2.placements.length,
      'a route with no kit ships none — it is a texture strip and nothing else');

    //And the manifest must NAME the kit asset. The build copies every GLB in the library, so
    //this failing looks like a bridge with no deck rather than a 404.
    const ids = doc.assets.map(a => a.id).sort();
    assert(ids.join(',') === 'kit-deck',
      'a kit piece is a REFERENCED asset — it goes in the manifest, and the unplaced import ' +
      'still does not (got ' + ids.join(',') + ')');
    assert(doc.counts.routes === 2, 'the census counts routes (got ' + doc.counts.routes + ')');

    //No routes and no objects → still no file at all.
    B.layers = {getState: () => ({layers: [pathsLayer('P9', [])]})};
    assert(B._objectSceneJson(side) === null,
      'an empty paths layer writes no objects.json — "has a paths layer" is not "has roads"');

    //The shipped runtime, in dependency order.
    const rt2 = B._distRuntimeJs;
    const iPS = rt2.indexOf('runtime/terrain/PathSolve.js');
    const iRMB = rt2.indexOf('runtime/objects/RouteMeshBuilder.js');
    const iRS = rt2.indexOf('runtime/objects/RouteScene.js');
    const iOS = rt2.indexOf('runtime/objects/ObjectScene.js');
    assert(iPS > -1 && iRMB > -1 && iRS > -1,
      'the route runtime ships — none of these three did before, which is why no build has ' +
      'ever drawn a road');
    assert(rt2.indexOf('core/curve.js') > -1 && rt2.indexOf('core/curve.js') < iPS,
      "PathSolve's densifier ships too, and ahead of it");
    assert(iRS > iRMB && iRS > iPS && iRS > iOS,
      'RouteScene loads after the builder, the solver, and the ObjectScene that drives it');
    const rs = fs.readFileSync(
      path.resolve(ROOT, 'src/js/runtime/objects/RouteScene.js'), 'utf8');
    assert(/materialsReady/.test(rs),
      'RouteScene waits on the material library — asking too early returns null rather than ' +
      'queueing, and the strip would render untextured forever with nothing to retry it');
    const os = fs.readFileSync(
      path.resolve(ROOT, 'src/js/runtime/objects/ObjectScene.js'), 'utf8');
    assert(/RouteScene/.test(os) && /assetIds/.test(os),
      'ObjectScene folds the routes\' kit assets into the download set — one manifest, one ' +
      'load pass, shared between a fence run and a hand-placed fence post');
  }

  //--- 10. STALE ROUTE CARVES ARE REPORTED, NEVER FIXED -------------------------------------
  //A build draws each road from the LIVE solve and the ground under it from the FILED carve
  //grids. A carve is re-filed only when its route is edited, so a world carved under older rules
  //ships roads sunk into the ground and crumpled at every junction, while the editor (which
  //drapes the ribbon over live ground) looks perfect. greenfield did exactly that on 2026-09-20.
  //The compile runs carveAudit AFTER the bake and records the verdict. It must: list stale
  //carves (drift over 5 cm, or filed for a route that is gone), pass clean ones, never fail the
  //build when the audit is missing or throws, and never touch the layer stack.
  chain = chain.then(() => {
    const calls = [];
    let disk = {};
    global.fetch = (url) => {
      const key = String(url).replace('/projects/w/', '');
      if(Object.prototype.hasOwnProperty.call(disk, key)){
        return Promise.resolve({ok: true, status: 200, json: () => Promise.resolve(disk[key])});
      }
      return Promise.resolve({ok: false, status: 404});
    };
    B._postFile = () => Promise.resolve(true);
    B._jsonToBase64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');
    B.writeMapJson = (d) => { disk['map.json'] = d.mapJson; return Promise.resolve(true); };
    B.layers = {getState: () => ({layers: []})};
    const hadRecarve = B.recarveRoutes;
    let recarved = 0;
    B.recarveRoutes = () => { recarved++; return Promise.resolve(0); };

    const run = (fit, carves) => {
      calls.length = 0;
      disk = {};
      B.director = {mapJson: syntheticMap(), materialExtensions: null};
      B._manifest = {name: 'w'};
      B._bakeReport = {steps: [], failed: 0};
      B.bake = () => { calls.push('bake'); return Promise.resolve(1); };
      if(fit === undefined) delete B.roadFitAudit;
      else B.roadFitAudit = (o) => { calls.push('fit:' + JSON.stringify(o)); return fit(); };
      B.carveAudit = (o) => { calls.push('carves:' + JSON.stringify(o)); return Promise.resolve(carves || []); };
      return B.compile(B.director, {});
    };
    //`stale` computed the way roadFitAudit does (B.ROAD_FIT: rms > 10 cm or worst > 0.5 m), so
    //these rows are what the real audit would hand back.
    const road = (route, worstM, rmsM) =>
      ({route: route, stations: 400, rmsM: rmsM, worstM: worstM, at: [1826.6, 2377.2], fellBack: 0,
        provisional: false, stale: rmsM > 0.10 || Math.abs(worstM) > 0.5});

    return run(() => Promise.resolve([
      road('route-1-618227', 0.02, 0.010),                   //fits
      road('route-2-567450', 3.4512, 0.94),                  //the greenfield number, before
      road('route-1-313506', -0.62, 0.04),                  //one bad stretch: worst > 0.5 m
      road('route-3-arm-seam', -0.244, 0.046)                //greenfield FRESH: the arm-mouth seam
    ]), [
      {carve: 'junction:j2126_2368', gone: true, driftM: null},   //orphan: still filed, still cut
      {carve: 'route-1-618227', gone: false, driftM: -0.606}      //shoulder-only drift: NOT stale
    ]).then((led) => {
      assert(calls[0] === 'bake' && calls[1] === 'fit:{"quiet":true}',
        'the road-fit audit runs AFTER the bake (fold settled) and quietly');
      const st = led.routesStale;
      assert(Array.isArray(st) && st.length === 3,
        'three stale entries: two roads off their ground and the orphan carve (got ' +
        JSON.stringify(st) + ')');
      assert(st[0].route === 'route-2-567450' && st[0].worstM === 3.451,
        '...worst first, in metres rounded to the millimetre');
      assert(st[0].at && st[0].at[0] === 1827 && st[0].at[1] === 2377, '...with where to fly');
      assert(st.some(c => c.carve === 'junction:j2126_2368' && c.gone),
        '...and the orphan carve is flagged as gone');
      assert(!st.some(c => c.route === 'route-3-arm-seam'),
        'a freshly re-carved road (rms 4.6 cm, 24 cm at a junction arm seam) is not stale');
      assert(!st.some(c => c.route === 'route-1-618227' || c.carve === 'route-1-618227'),
        'a road that FITS is not stale even when carveAudit drifts on its shoulder — the false ' +
        'alarm greenfield raised right after a clean recarve');
      assert(recarved === 0, 'the compile NEVER re-carves: a build does not edit the layer stack');
      return run(() => Promise.resolve([road('route-2-567450', 0.08, 0.02),
                                        road('route-x', 0.3, 0.12)]));   //off along its length
    }).then((led) => {
      assert(Array.isArray(led.routesStale) && led.routesStale.length === 1 &&
             led.routesStale[0].route === 'route-x',
        'rms over 10 cm is stale even with no single point over 0.5 m; a road that fits is not');
      return run(() => Promise.resolve([road('route-2-567450', 0.08, 0.02)]));
    }).then((led) => {
      assert(Array.isArray(led.routesStale) && led.routesStale.length === 0,
        'roads that fit their ground record routesStale: []');
      return run(() => Promise.resolve([
        Object.assign(road('route-2-567450', 0.52, 0.12), {provisional: true, stale: false})]));
    }).then((led) => {
      assert(led.routesStale === 'unchecked',
        'a check over half-loaded ground (provisional) records "unchecked" — neither stale nor clean');
      return run(() => Promise.reject(new Error('audit exploded')));
    }).then((led) => {
      assert(led.routesStale === 'unchecked' && led.buildId,
        'an audit that throws records "unchecked" and the build still completes');
      return run(undefined);
    }).then((led) => {
      assert(led.routesStale === 'unchecked',
        'no roadFitAudit loaded (layer-bridge absent) records "unchecked", not a clean bill');
      const LBD = path.resolve(ROOT, 'editor/src/layer-bridge');
      const lb = fs.readdirSync(LBD).filter(f => f.endsWith('.js')).sort().map(f => fs.readFileSync(path.join(LBD, f), 'utf8')).join('\n');
      assert(/B\.ROAD_FIT = \{ rmsM: 0\.10, worstM: 0\.5 \}/.test(lb),
        'B.ROAD_FIT is still rms 0.10 / worst 0.5 — the fake rows above assume it; change both');
      const modal = fs.readFileSync(path.resolve(ROOT, 'editor/ui/modals.jsx'), 'utf8');
      assert(/routesStale/.test(modal),
        'the Compile modal surfaces stale roads — a console warning alone is how this shipped');
      if(hadRecarve) B.recarveRoutes = hadRecarve; else delete B.recarveRoutes;
      delete B.carveAudit; delete B.roadFitAudit;
    });
  });

  //--- 11. "ENCRYPT OBJECT FILES" -----------------------------------------------------------
  //With the project setting on, every object file the build ships is encrypted in place by the
  //dev server (/editor-api/encrypt-dist, editor/scripts/asset-crypto.mjs) and objects.json carries
  //the per-asset keys. What the compile must get right: ask for every shipped object file and its
  //size-pass siblings, AFTER the copies (it encrypts what ships) and BEFORE the content versions
  //(?b= must be the hash of the ENCRYPTED bytes, or a visitor's cache serves stale plain files);
  //ship keys only for assets the manifest names; and FAIL rather than ship in the clear when the
  //server cannot encrypt \u2014 the setting exists because some licences ask for it.
  chain = chain.then(() => {
    const calls = [], writes = {};
    let disk = {}, encryptImpl = null;
    const realFetch = global.fetch;
    global.fetch = (url, init) => {
      if(String(url) === '/editor-api/encrypt-dist'){
        const body = JSON.parse(init.body);
        calls.push('encrypt:' + body.files.join(','));
        return encryptImpl(body);
      }
      const key = String(url).replace('/projects/w/', '');
      if(Object.prototype.hasOwnProperty.call(disk, key)){
        return Promise.resolve({ok: true, status: 200, json: () => Promise.resolve(disk[key])});
      }
      return Promise.resolve({ok: false, status: 404});
    };
    B._postFile = (p, b64) => {
      if(/objects\.json$/.test(p)){ calls.push('write:objects.json'); writes.objects = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); }
      return Promise.resolve(true);
    };
    B._jsonToBase64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');
    B.writeMapJson = (d) => { disk['map.json'] = d.mapJson; return Promise.resolve(true); };
    const placed = [{id: 'L1', kind: 'objects', name: 'Trees', visible: true,
                     opLog: {ops: [{kind: 'place', payload: {instances: [{id: 'i1', assetId: 'obj-2', x: 1, z: 2, scale: 1, rotationY: 0}]}}]}}];
    B.layers = {getState: () => ({layers: placed}), serialize: () => ({layers: placed.map(l => Object.assign({}, l, {opLog: l.opLog.ops}))})};
    const KEY = Buffer.alloc(32, 9).toString('base64');
    const ok = (body) => Promise.resolve({ok: true, status: 200, json: () => Promise.resolve({
      ok: true,
      keys: Object.fromEntries(body.files.map(f => { const m = /^objects\/(?:textures\/(.+?)(?:\.ktx2)?|([^/]+)\/[^/]+)$/.exec(f); return [m[1] ? 'tex:' + m[1] : m[2], 'k-' + (m[1] || m[2])]; })),
      files: Object.fromEntries(body.files.filter(f => !/-fallback/.test(f)).map(f => [f, {hash: 'enc' + f.length.toString(16).padStart(9, '0'), bytesIn: 100, bytesOut: 80, gzip: true}])),
      skipped: body.files.filter(f => /-fallback/.test(f))
    })});
    const run = (on, impl) => {
      calls.length = 0; delete writes.objects;
      encryptImpl = impl || ok;
      disk = {'objects.json': {assets: [
        {id: 'obj-2', name: 'oak', file: 'obj-2.glb', config: {}, size: {x: 1, y: 2, z: 1}},
        {id: 'obj-77', name: 'unused', file: 'obj-77.glb', config: {}}]}};
      B.director = {mapJson: syntheticMap(), materialExtensions: null};
      B._manifest = {name: 'w'};
      B._bakeReport = {steps: [], failed: 0};
      B.bake = () => Promise.resolve(1);
      B.assetEncryption = () => ({on: on, key: on ? KEY : null});
      return B.compile(B.director, {bake: false});
    };
    const restore = () => { global.fetch = realFetch; delete B.assetEncryption; };
    return run(true).then((led) => {
      const enc = calls.filter(c => c.indexOf('encrypt:') === 0);
      const files = enc.join(',').replace(/encrypt:/g, '').split(',');
      assert(enc.length >= 1 && files.includes('objects/obj-2/lod0.glb') && files.includes('objects/obj-2/lod0-fallback.glb'),
        'with the setting on, the compile asks the server to encrypt each shipped model and its -fallback.glb (got ' + JSON.stringify(files) + ')');
      const lastEnc = calls.lastIndexOf(enc[enc.length - 1]);
      assert(calls.indexOf('write:objects.json') < calls.indexOf(enc[0]) && calls.slice(lastEnc).includes('write:objects.json'),
        '...after objects.json and the copies are written, and objects.json is written again after');
      const doc = writes.objects;
      assert(doc && doc.crypto && doc.crypto.v === 1 && doc.crypto.keys['obj-2'] === 'k-obj-2',
        'objects.json carries the placed asset\'s key (crypto.keys)');
      assert(doc && !doc.crypto.keys['obj-77'] && !JSON.stringify(doc).includes(KEY),
        '...but no key for an asset nothing places, and never the project\'s own key');
      const a = doc && doc.assets.find(x => x.id === 'obj-2');
      assert(a && /\?b=enc0+[0-9a-f]+$/.test(a.url),
        'the model\'s ?b= version is the hash of the ENCRYPTED file (got ' + (a && a.url) + ')');
      assert(led.encryption && led.encryption.on === true && led.encryption.files >= 1, 'dist.json records the encryption pass');
      return run(false);
    }).then((led) => {
      assert(!calls.some(c => c.indexOf('encrypt:') === 0) && !(writes.objects && writes.objects.crypto),
        'with the setting off nothing is encrypted and objects.json has no crypto block');
      assert(led.encryption && led.encryption.on === false, '...and dist.json says it was off');
      return run(true, () => Promise.resolve({ok: false, status: 404, text: () => Promise.resolve('')}))
        .then(() => false, (e) => e);
    }).then((err) => {
      assert(err && /too old to encrypt/.test(err.message),
        'a server that cannot encrypt FAILS the compile instead of shipping the files in the clear');
      restore();
    }, (e) => { restore(); throw e; });
  });

  chain.then(() => {
    console.log((fail ? '\u2717 ' : '\u2713 ') + 'check-compile: ' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
  }, (err) => {
    console.error('  \u2717 check-compile threw: ' + (err && err.stack || err));
    process.exit(1);
  });
}

