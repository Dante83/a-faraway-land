//map.json schema validation. The format is versioned and additive — a map
//with version <= runtime version loads silently; a map with version > runtime
//version loads but emits a warning listing unrecognised top-level fields
//(the runtime renders what it understands and ignores the rest).

ALand.core = ALand.core || {};

//Top-level fields recognised by this runtime version.
//When new first-class fields are added in future versions (objects, scripts,
//lighting, simulation, ...) add their names here.
ALand.core.KNOWN_MAP_FIELDS = [
  'version', 'bounds', 'sources', 'materials', 'layers',
  //Next-wave chunks. `lighting` (baked AO/GI + real-time lights), `simulation`
  //(water depth/flow params for a-water), `physics` (the navmesh/avatar-contract bake:
  //a pointer sidecar — physics: { url: 'navmesh.json', version: 1 } — whose shape is
  //frozen by NavmeshTileExport + the a-land-avatar-contract doc; tiles ride
  //sources.navmesh like water/light pyramids).
  //Sound ships as a sibling `soundscape.json` artifact (echo-engine's frozen shape),
  //not embedded here, mirroring how bakes live alongside the map.
  //
  //`lighting` — the round-2 bake contract, produced by runtime/terrain/LightBake.js and
  //sliced by LightTileExport.js. All THREE products are SUN-INDEPENDENT: the sky's own
  //irradiance stays real-time (a-starry-sky drives ambientLightColor), and the bake only
  //hands the shader the fields that OCCLUDE it. So changing the time of day never needs a
  //re-bake — only moving geometry or a static light does.
  //  probes: { file: 'lighting-probes.bin',
  //            bounds: {min:{x,y,z}, max:{x,y,z}},   dims: {nx,ny,nz},
  //            stride: 12, fields: 'sh-l1-packed-rgb', dtype: 'float16', endian: 'little',
  //            order: 'x-fastest,y,z',
  //            layout: 'terrain'|'box', layers: {first, h0, ratio}, baseOffset, baseDtype:'float32' }
  //    — SH-L1 IRRADIANCE probes with the cosine lobe pre-folded (core/lights.shPackL1: per
  //    colour (c.x, c.y, c.z, c0), so E(N) = c0 + c·N), half floats, index = x + nx*(y + ny*z).
  //    `layout: 'terrain'` (the default since 2026-10-06): probe (ix,iy,iz) sits at
  //    base[ix + nx*iz] + lights.probeLayerHeight(iy, layers) — layers FOLLOW THE GROUND —
  //    and the nx·nz float32 column bases follow the SH block at byteOffset `baseOffset`.
  //    `layout: 'box'`: layers evenly spaced over bounds.min.y..max.y.
  //    One encoder/decoder pair: core/lights.encodeProbeFile / decodeProbeFile.
  //    OLDER FILES: fields 'sh-l2-rgb', stride 27, dtype float32 — SH-L2 RADIANCE, coefficient-
  //    major with RGB interleaved (probe[c*3 + {0,1,2}]), always box layout. Still read.
  //    Objects sample it through core/lights.sampleProbes (trilerp + cosine-lobe convolution).
  //    NOTE the shapes: `bounds` is NESTED and `dims` is an OBJECT, because that is what
  //    LightBake.run returns and what ObjectMaterial.setProbeVolume reads. This comment used
  //    to claim flat bounds and a [nx,ny,nz] array; it was documentation drift, and a reader
  //    built to it would have failed against every bake ever produced. The manifest carries
  //    `dtype`/`fields` because a big world may ship the L1/float16 reduction instead of full
  //    L2 float32 — lossless for the GPU path, which only ever consumes shPackL1's 12 floats.
  //  tiles:  { url: 'tiles/light', source: 'light', tileSize, maxLod, wrote: {lod:[[x,y]…]},
  //            channels: {r:'ao', g:'bentNormalX', b:'bentNormalZ', a:'skyVisibility'} }
  //    — terrain occlusion pyramid (WaterTileExport layout). MULTIPLIES the live ambient.
  //    Missing tile = fully open (ao=1, bent normal = up, skyVis=1), the dry-tile rule.
  //  giTiles: { url: 'tiles/light-gi', source: 'lightGI', tileSize, maxLod, wrote: <SAME>,
  //             channels: {rgb:'irradiance'}, encoding: 'sqrt', irradianceRange: <lux> }
  //    — terrain irradiance pyramid, sqrt-encoded over irradianceRange (decode: v²·range).
  //    ADDS the light the runtime cannot make: the shadowed direct of every static AREA
  //    and GI source (three.js has no visibility term in its LTC area-light integral, so
  //    it can never shadow one) plus the indirect bounce of every static light. Missing
  //    tile = unlit. A light is in EXACTLY ONE world — see core/lights.bakeRole(), which is
  //    the ONE place that rule is decided (static point/spot are the deliberate 'both': live
  //    direct + baked bounce, disjoint halves, nothing counted twice).
  //  objectSky: { file: 'lighting-objects.json', count, heights: [0.15, 0.5, 0.9], rays } | null
  //    — every placed object's OWN sky (LightBake's object sky pass, 2026-12-06): how much of the
  //    dome it sees at three heights up its box, occluded by the terrain and every OTHER object
  //    (solids stop rays, foliage thins them) and never by itself — one rule for trees, shrubs,
  //    rocks, houses and bridges alike. The file is {version, heights, rays, fields, byId: {<inst
  //    id>: [skyBottom, skyMid, skyTop, bottomY, height]}}. Objects' sky light (diffuse and
  //    reflection) is scaled by it (ObjectMaterial alandSkyVisAt); an instance missing from it, or
  //    a bake without it, takes the terrain skyline alone.
  //  skyVolume: { file: 'lighting-sky.bin', nx, nz, heights: [m above ground…], rays, extent: [x, z],
  //               groundRange: [lo, hi], layout } | null
  //    — the SAME sky as objectSky, for receivers that MOVE (an avatar, a character): sampled on a
  //    terrain-following grid (columns at cell centres over `extent`, samples `heights` metres
  //    above each column's ground). Bytes, layer-major (layer, z, x): heights.length visibility
  //    layers, then the column ground as two layers (16 bits, hi then lo, over groundRange).
  //    ObjectMaterial.setSkyVolume uploads it as one R8 array texture; ensurePhotometry's sunShadow
  //    path reads it (alandSkyVolAt). Absent → those receivers take the terrain skyline.
  //  `wrote` is ONE index shared by both pyramids — LightTileExport.buildTile emits both
  //    payloads or neither, so a tile listed there has exactly two files. It is not an
  //    optimisation: a dist build is served from static hosting with no directory listing,
  //    and TileStreamer negative-caches a 404 permanently, so a manifest that overstates
  //    what exists poisons those tiles for the session.
  //  irradianceRange rides here so decode always matches the bake that wrote it; LightBake
  //    snaps it to a 1-2-5-10 ladder (_friendlyRange) so re-bakes rarely re-scale the tiles.
  //  surface: { texels, extent: [x, z] } — the bake's own lightmap resolution. A build
  //    stitches the coarsest tile lod that still carries it (LightReader.stitchLod).
  //  groundAlbedo: [r, g, b] — the world's mean LINEAR ground albedo, for objects' analytic
  //    sun ground-bounce. Absent → LightBake.DEFAULT_ALBEDO grey.
  //  horizon: { mode: 'runtime', resolution, azimuths, soft, worldX, worldZ, sourceLod? }
  //    — the terrain's SUN SELF-SHADOW, and the one `lighting` product that is a RECIPE
  //    rather than data. Per texel it is the skyline angle in K compass directions, so the
  //    shader shadows a fragment whenever the sun's altitude drops below the skyline toward
  //    the sun's azimuth: ONE field covers every hour there will ever be. It used to ship as
  //    a 55.6 MB atlas PNG — larger than the height pyramid it is DERIVED FROM, re-fetched
  //    every load. It is a pure function of the heightfield, so the client recomputes it
  //    instead (runtime/terrain/HorizonRuntime.js, in a worker, ~1.5 s), and these are the
  //    parameters the sweep needs. `soft` is the penumbra half-width in radians — a shader
  //    constant, not baked data, changeable live. `sourceLod` is normally ABSENT: the height
  //    lod is derived from `resolution` so the tiles read match the grid's spacing, and
  //    pinning it freezes a choice that should follow the resolution.
  //
  //`sun` — the world's OWN sun, so a compiled build can light itself. Six authored numbers,
  //the core/sun-cycle.js state: { time, arc, heading, intensity, turbidity, ambient }.
  //Deliberately the AUTHORED state and not the evaluated direction/colour/intensity: those
  //are derived by SunCycle.evaluate(), and freezing them here would make the sun unmovable
  //at runtime. runtime/components/land-terrain.js builds a directional+ambient pair from it
  //when nothing else in the scene authors a directional light, and stands that pair down if
  //a sibling (a-starry-sky) later does — a real sky is the better sun in every way, this is
  //only what keeps a standalone build from rendering black.
  //
  //It does NOT invalidate the light bake. Every `lighting` product above is sun-independent
  //by construction, so moving `sun` re-lights the world with no re-bake at all.
  //
  //`sound` — a-land's OWN sound bakes (echo's product is still soundscape.json, above). Today
  //only `sound.windEnv = { url: 'wind-env.bin', version, cellM }`: the baked wind environment
  //(runtime/terrain/WindEnv) — surface types, swaying-canopy energy and gorge walls on a
  //coarse grid, so a build can hear what the wind blows over without decoding its splat.
  //
  //`presentation` — what a page shows while the world loads, written by Compile into the
  //SHIPPED map.json only: { name, loadingImage?, terms?, agree?, credits?, builtWith?, avatarBadge? } (image path
  //relative to map.json; credits = [{items[], kinds[], authors[]?|author?, url?, license?,
  //previews[]? ({kind, name, id|url})}]; builtWith = [{name, url}]). Read by
  //runtime/components/aland-loader.js when the host page did not pass its own.
  //
  //`materialArrays` — the terrain's albedo/normal/ORM as baked KTX2 (Basis) 2D arrays, written by
  //Compile into the SHIPPED map.json only, and only when a KTX tool was installed and the project's
  //Texture compression is not Off:
  //{ version: 1, mode: 'small'|'balanced'|'quality', codec: 'etc1s'|'etc1s+uastc'|'uastc',
  //  width, height, layers, names: [material names in id order],
  //  albedo, normal, orm: paths relative to map.json, sources: [names whose PNGs still load] }.
  //Read by runtime/shading/MaterialLibrary.js (_precompiledPlan); the material PNGs ship too and
  //are the fallback. The editor's save strips it (project-file.js cleanMapJson).
  'lighting', 'simulation', 'physics', 'sun', 'sound', 'presentation', 'materialArrays'
];

//Vertical ranges. TWO fields, deliberately distinct — read this before touching
//anything that converts a stored height to metres.
//
//  bounds.heightEncoding — IMMUTABLE. The denominator of the stored [0,1] height
//    encoding: metres = enc[0] + stored * (enc[1] - enc[0]). Fixed at project
//    creation and never written again, because changing it would silently
//    re-scale every height tile, journal delta, and op payload on disk.
//  bounds.verticalRange — the AUTHORING clamp. How high the brushes may build and
//    where the UI sliders sit. Free to change at any time; changing it must move
//    no geometry whatsoever.
//
//The rule for call sites: if the value converts stored <-> metres, it is the
//ENCODING. Only UI clamps and brush amplitude scaling read the authoring range.
//
//The verticalRange fallback below is load-bearing, not defensive — every test
//suite builds mapJson with verticalRange alone, and a pre-migration map.json has
//no heightEncoding at all. Both must keep decoding exactly as they always did.
ALand.core.heightEncoding = function(mapJson){
  var b = mapJson && mapJson.bounds;
  if(!b) return [0, 1];
  return b.heightEncoding || b.verticalRange || [0, 1];
};

//The authoring clamp, falling back to the encoding when a map predates the split
//(pre-migration those two are equal by construction, so this is exact).
ALand.core.authoringRange = function(mapJson){
  var b = mapJson && mapJson.bounds;
  if(!b) return [0, 1];
  return b.verticalRange || b.heightEncoding || [0, 1];
};

//The terrain's MEASURED relief in metres, [lowest ground, highest ground], written by
//exportLightTiles from the light bake's own scan of the height grid. A THIRD range, and
//deliberately so — it answers a question neither of the two above can:
//
//  heightEncoding is the storage envelope (greenfield: [-200, 4000])
//  verticalRange  is what the brushes may reach ([-200, 4000] too)
//  relief         is where the ground ACTUALLY is ([-42.15, 70.44])
//
//Anything sizing itself to the world's real shape wants this one: the LOD ladder's
//altitude term (a camera above the highest ridge needs no ground tessellation under it)
//and the compiled build's camera spawn both used to read the encoding ceiling and were
//therefore reasoning about 4 km of empty air.
//
//Optional and often absent — a world that has never been light-baked has no relief — so
//this falls back to the encoding, which is the conservative answer: an envelope always
//contains the ground, it is just loose. Never fall back the other way.
ALand.core.reliefRange = function(mapJson){
  var b = mapJson && mapJson.bounds;
  var r = b && b.relief;
  if(Array.isArray(r) && r.length === 2 && isFinite(r[0]) && isFinite(r[1]) && r[1] >= r[0]) return r;
  return ALand.core.heightEncoding(mapJson);
};

//(There is deliberately NO authoring→stored amplitude factor here. Brush amplitudes
//are authored in ABSOLUTE METRES and converted with the encoding span alone — see
//ALand.runtime.tools.strengthToMetres. Tying brush feel to the authoring range was
//the earlier design and it did not survive extreme worlds.)

//Validate a parsed map.json object.
//Returns {valid: boolean, errors: [string], warnings: [string]}.
ALand.core.validateMap = function(mapJson){
  var errors = [];
  var warnings = [];

  if(!mapJson || typeof mapJson !== 'object'){
    return {valid: false, errors: ['map must be an object'], warnings: []};
  }

  if(typeof mapJson.version !== 'string'){
    errors.push('map.version (string) is required');
  } else {
    try {
      var mapV = ALand.core.parseVersion(mapJson.version);
      var runtimeV = ALand.core.parseVersion(ALand.VERSION);
      if(ALand.core.compareVersions(mapV, runtimeV) > 0){
        var unknown = Object.keys(mapJson).filter(function(k){
          return ALand.core.KNOWN_MAP_FIELDS.indexOf(k) === -1;
        });
        warnings.push(
          'map.json version ' + mapJson.version + ' is newer than a-land runtime ' + ALand.VERSION +
          (unknown.length ? '; unrecognised fields ignored: ' + unknown.join(', ') : '')
        );
      }
    } catch(e){
      errors.push('map.version: ' + e.message);
    }
  }

  if(!mapJson.bounds || typeof mapJson.bounds !== 'object'){
    errors.push('map.bounds is required');
  } else {
    if(!Array.isArray(mapJson.bounds.size) || mapJson.bounds.size.length !== 2){
      errors.push('map.bounds.size must be [width, depth]');
    }
    //Both vertical ranges are optional (a pre-migration map carries only
    //verticalRange; the accessors above cover every combination), but a
    //malformed one decodes the whole world at the wrong scale rather than
    //failing loudly — so shape-check whatever IS present.
    ['heightEncoding', 'verticalRange'].forEach(function(f){
      var v = mapJson.bounds[f];
      if(v === undefined) return;
      if(!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'number' || typeof v[1] !== 'number'){
        errors.push('map.bounds.' + f + ' must be [min, max] numbers');
      } else if(!(v[1] > v[0])){
        errors.push('map.bounds.' + f + ' must have max > min');
      }
    });
    //relief is measured, not authored, so max === min is legal: a perfectly flat world
    //has one height and that is a true statement about it, not a malformed range.
    var rel = mapJson.bounds.relief;
    if(rel !== undefined){
      if(!Array.isArray(rel) || rel.length !== 2 || typeof rel[0] !== 'number' || typeof rel[1] !== 'number'){
        errors.push('map.bounds.relief must be [min, max] numbers');
      } else if(!(rel[1] >= rel[0])){
        errors.push('map.bounds.relief must have max >= min');
      }
    }
    //Authoring outside the encoding envelope isn't an error — the brush clamps
    //and the terrain still decodes — but it means the author cannot reach part
    //of the range the UI is offering, which is worth saying out loud.
    var enc = mapJson.bounds.heightEncoding, auth = mapJson.bounds.verticalRange;
    if(Array.isArray(enc) && Array.isArray(auth) && enc.length === 2 && auth.length === 2 &&
       (auth[0] < enc[0] || auth[1] > enc[1])){
      warnings.push(
        'map.bounds.verticalRange [' + auth[0] + ',' + auth[1] + '] falls outside ' +
        'heightEncoding [' + enc[0] + ',' + enc[1] + ']; heights beyond the envelope will clamp'
      );
    }
  }

  if(!mapJson.sources || typeof mapJson.sources !== 'object'){
    errors.push('map.sources is required');
  } else {
    Object.keys(mapJson.sources).forEach(function(name){
      var src = mapJson.sources[name];
      if(typeof src.type !== 'string')     errors.push('sources.' + name + '.type required');
      if(typeof src.url !== 'string')      errors.push('sources.' + name + '.url required');
      if(typeof src.tileSize !== 'number') errors.push('sources.' + name + '.tileSize required');
      if(typeof src.maxLod !== 'number')   errors.push('sources.' + name + '.maxLod required');
    });
  }

  //Materials: array of {name, albedo, normal, orm, [height], [tiling], [heightBlend], [color],
  //[surfaceType], [acoustic]}.
  //`height` is the optional material-scale heightmap for parallax-occlusion
  //mapping. Missing → MaterialLibrary substitutes a flat 128 layer (no POM).
  //`surfaceType` (e.g. 'grass'|'rock'|'water') + optional `acoustic` {low,mid,high}
  //override tag the surface for the sound bake (echo-engine's materialAbsorption).
  //surfaceType also picks the wet-ground defaults (MaterialLibrary.WETNESS_BY_SURFACE),
  //which optional `porosity` (0..1) and `capillaryRiseM` (m) override per material.
  //See core/acoustics.js. Optional `movement` overrides the surface's navmesh/avatar
  //movement properties (friction/sink/deformation — see core/movement.js); also
  //renderer-ignored. Names get cross-referenced from layer
  //channelMaps below.
  var materialNames = {};
  if(!Array.isArray(mapJson.materials)){
    errors.push('map.materials must be an array');
  } else {
    mapJson.materials.forEach(function(m, i){
      if(typeof m !== 'object' || m === null){
        errors.push('materials[' + i + '] must be an object');
        return;
      }
      var label = 'materials[' + i + ']' + (typeof m.name === 'string' ? '("' + m.name + '")' : '');
      if(typeof m.name !== 'string')   errors.push(label + '.name required (string)');
      else                              materialNames[m.name] = i;
      if(typeof m.albedo !== 'string') errors.push(label + '.albedo required (string)');
      //normal/orm are optional like height: an albedo-only material (e.g. a prototype
      //texture pack) saves only albedo.png, and MaterialLibrary._rasterizeLayer fills the
      //neutral defaults (flat 128,128,255 normal; 255,230,0 ORM) for whatever is absent.
      if(m.normal !== undefined && typeof m.normal !== 'string') errors.push(label + '.normal must be a string path');
      if(m.orm    !== undefined && typeof m.orm    !== 'string') errors.push(label + '.orm must be a string path');
      if(m.height      !== undefined && typeof m.height      !== 'string') errors.push(label + '.height must be a string path');
      if(m.emissive    !== undefined && typeof m.emissive    !== 'string') errors.push(label + '.emissive must be a string path');
      if(m.tiling      !== undefined && typeof m.tiling      !== 'number') errors.push(label + '.tiling must be a number');
      if(m.emissiveIntensity !== undefined && (typeof m.emissiveIntensity !== 'number' || m.emissiveIntensity < 0)) errors.push(label + '.emissiveIntensity must be a number ≥ 0 (nits)');
      if(m.heightBlend !== undefined && typeof m.heightBlend !== 'number') errors.push(label + '.heightBlend must be a number');
      if(m.displacementScale !== undefined && typeof m.displacementScale !== 'number') errors.push(label + '.displacementScale must be a number (world metres)');
      //Authoring state that has to survive a reload, because saveMaterials writes the RAW
      //source maps: the DX(-Y)→GL(+Y) green flip and the ORM channel routing are applied on
      //load rather than baked into the bytes, so losing them reloads the material wrong.
      if(m.normalFlipY !== undefined && typeof m.normalFlipY !== 'boolean') errors.push(label + '.normalFlipY must be a boolean');
      if(m.ormRouting !== undefined){
        if(typeof m.ormRouting !== 'object' || m.ormRouting === null){
          errors.push(label + '.ormRouting must be an object {ao,rough,metal}');
        } else {
          ['ao', 'rough', 'metal'].forEach(function(slot){
            var ch = m.ormRouting[slot];
            if(ch !== undefined && ch !== 'r' && ch !== 'g' && ch !== 'b')
              errors.push(label + '.ormRouting.' + slot + " must be 'r', 'g' or 'b'");
          });
        }
      }
      //Editor-side organizational tag; null means unfiled.
      if(m.folder !== undefined && m.folder !== null && typeof m.folder !== 'string') errors.push(label + '.folder must be a string or null');
      if(m.persistDir !== undefined && typeof m.persistDir !== 'string') errors.push(label + '.persistDir must be a string');
      //Sound (echo-engine) acoustic tags — optional, renderer-agnostic.
      if(m.surfaceType !== undefined && typeof m.surfaceType !== 'string') errors.push(label + '.surfaceType must be a string');
      if(m.porosity !== undefined && !(typeof m.porosity === 'number' && m.porosity >= 0 && m.porosity <= 1)) errors.push(label + '.porosity must be a number in [0,1]');
      if(m.capillaryRiseM !== undefined && !(typeof m.capillaryRiseM === 'number' && m.capillaryRiseM >= 0)) errors.push(label + '.capillaryRiseM must be a number >= 0');
      if(m.acoustic !== undefined){
        if(typeof m.acoustic !== 'object' || m.acoustic === null){
          errors.push(label + '.acoustic must be an object {low,mid,high}');
        } else {
          ['low', 'mid', 'high'].forEach(function(band){
            var v = m.acoustic[band];
            if(v !== undefined && (typeof v !== 'number' || v < 0 || v > 1))
              errors.push(label + '.acoustic.' + band + ' must be a number in [0,1]');
          });
        }
      }
      //Movement (navmesh/avatar) override — optional, partial, renderer-agnostic.
      //Ranges mirror core/movement.js resolveMovement clamps. See that file for semantics.
      if(m.movement !== undefined){
        if(typeof m.movement !== 'object' || m.movement === null){
          errors.push(label + '.movement must be an object (see core/movement.js)');
        } else {
          var mvRanges = {
            staticFriction: [0, 3], kineticFriction: [0, 3],
            sinkDepthM: [0, 5], maxSinkM: [0, 5],
            drag: [0, 1], suction: [0, 1], restitution: [0, 1], squish: [0, 1],
            reboundTimeS: [0, Infinity], wetnessRate: [0, 1], soilingRate: [-1, 1]
          };
          Object.keys(mvRanges).forEach(function(f){
            var v = m.movement[f];
            if(v !== undefined && (typeof v !== 'number' || v < mvRanges[f][0] || v > mvRanges[f][1]))
              errors.push(label + '.movement.' + f + ' must be a number in [' +
                mvRanges[f][0] + ',' + (mvRanges[f][1] === Infinity ? '∞' : mvRanges[f][1]) + ']');
          });
          if(m.movement.animTag !== undefined && typeof m.movement.animTag !== 'string')
            errors.push(label + '.movement.animTag must be a string');
        }
      }
    });
  }

  //Layers: array of {source: sourceName, channelMap?: {r,g,b,a,r2,g2,b2,a2: materialName}}.
  //Cross-validates against sources + materials defined above.
  //
  //channelMap is LEGACY and now optional. It described one slot→material mapping for the
  //whole world, which is exactly the eight-materials-per-map ceiling that per-texel index
  //tiles (sources.splatIdx / splatIdx2) removed. A map that ships index tiles ignores it
  //entirely; a map without them still uses it, and the director synthesizes constant index
  //tiles from it so both kinds render through the same path. All EIGHT keys are validated —
  //the old loop checked only r/g/b/a while the runtime read all eight, so a typo'd r2..a2
  //silently painted nothing.
  var CHANNEL_KEYS = ['r', 'g', 'b', 'a', 'r2', 'g2', 'b2', 'a2'];
  if(!Array.isArray(mapJson.layers)){
    errors.push('map.layers must be an array');
  } else {
    var sourceNames = (mapJson.sources && typeof mapJson.sources === 'object') ? Object.keys(mapJson.sources) : [];
    var hasIdx = !!(mapJson.sources && mapJson.sources.splatIdx);
    mapJson.layers.forEach(function(l, i){
      if(typeof l !== 'object' || l === null){
        errors.push('layers[' + i + '] must be an object');
        return;
      }
      if(typeof l.source !== 'string'){
        errors.push('layers[' + i + '].source required (string)');
      } else if(sourceNames.indexOf(l.source) === -1){
        errors.push('layers[' + i + '].source "' + l.source + '" not in map.sources');
      }
      if(l.channelMap === undefined || l.channelMap === null){
        if(!hasIdx && i === 0){
          warnings.push('layers[0] has no channelMap and the map declares no splatIdx source; ' +
                        'no materials can be resolved for the splat weights');
        }
        return;
      }
      if(typeof l.channelMap !== 'object'){
        errors.push('layers[' + i + '].channelMap must be an object of channel → material name');
        return;
      }
      CHANNEL_KEYS.forEach(function(ch){
        var name = l.channelMap[ch];
        if(name === undefined) return; //optional per channel
        if(typeof name !== 'string'){
          errors.push('layers[' + i + '].channelMap.' + ch + ' must be a material name (string)');
        } else if(!(name in materialNames)){
          errors.push('layers[' + i + '].channelMap.' + ch + ' "' + name + '" not in map.materials');
        }
      });
    });
  }

  return {valid: errors.length === 0, errors: errors, warnings: warnings};
};
