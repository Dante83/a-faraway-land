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
      ['albedo', 'normal', 'orm', 'height'].forEach(slot => {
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
}

//--- 5: the shipped runtime excludes bake-time code ------------------------------------------------
{
  const js = B._distRuntimeJs;
  assert(js.length > 10, 'the runtime list is populated (' + js.length + ' files)');
  for(const banned of ['LightBake.js', 'LightTileExport.js', 'WaterSolve.js', 'NavmeshBake.js',
                       'ErosionBake.js', 'SoundProbeBake.js', 'ObjectLibrary.js']){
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
}

//--- 6: index.html is self-contained ------------------------------------------------------------
{
  const html = B._distIndexHtml('my world', {lighting: true});
  assert(html.indexOf('./map.json') > 0, 'index.html points at the sibling map.json');
  assert(html.indexOf('./lib/ALand.js') > 0, 'index.html loads the runtime from ./lib');
  assert(html.indexOf('../../src/js') < 0, 'no dev-tree paths leak into the build');
  assert(html.indexOf('/projects/') < 0, 'no dev-server mount paths leak into the build');
  //A-Frame is the one permitted remote; everything else must be local.
  const remotes = (html.match(/src="https?:\/\/[^"]+"/g) || []);
  assert(remotes.length === 1 && /aframe/.test(remotes[0]),
    'exactly one remote script (A-Frame); got ' + JSON.stringify(remotes));
  //A world name with markup in it must not break out of the title.
  const nasty = B._distIndexHtml('<script>x</script>', {});
  assert(nasty.indexOf('<title><script>') < 0, 'the world name is escaped into the title');
}

console.log((fail ? '✗ ' : '✓ ') + 'check-compile: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
