//TerrainDirector orchestrates one a-land terrain instance.
//Owns: WorldAuthority, MaterialExtensions registry, MaterialLibrary,
//per-source TileCaches + TileStreamers (height + splat), and the visible
//CDLODPatch pool.
//
//Each tick:
//  1. Read camera world position + compute motion factor.
//  2. For each LOD level, walk a ring of tiles around the camera. A tile is
//     "needed" iff in-bounds AND its distance-from-camera falls in this LOD
//     level's distance band (per ALand.core.tileMath.lodForDistance).
//  3. Enqueue any needed-but-not-cached tiles into BOTH streamers
//     (heightmap + splatmap if a splat source is declared).
//  4. Reconcile patches: a patch becomes visible only when BOTH its height
//     and (if splat source present) splat tiles are loaded. Per-LOD CDLOD
//     morph distances + camera position uniform-pushed each frame.
//
//All scene-state mutations route through this.worldAuthority.

ALand.runtime = ALand.runtime || {};
ALand.runtime.director = ALand.runtime.director || {};

ALand.runtime.director.TerrainDirector = function(opts){
  this.sceneEl = opts.sceneEl;
  this.parentObject3D = opts.parentObject3D;
  this.camera = opts.camera;
  this.mapUrl = opts.mapUrl;

  this.mapJson = null;
  this.heightSource = null;
  this.splatSource = null;
  this.splat2Source = null;

  this.worldAuthority = new ALand.core.WorldAuthority();
  this.materialExtensions = new ALand.core.MaterialExtensions();

  //Capacity sized for the quadtree working set: ~40-60 tiles visible across
  //the LOD pyramid, plus parent (morph-target) tiles, plus split prefetch.
  //The old 64 was tight enough that the LRU could evict tiles still in use,
  //and the resulting re-fetch loop delayed LOD swaps past their morph zone
  //(visible as patches popping mid-morph). 192 height tiles ≈ 50MB of R32F.
  this.heightCache = new ALand.runtime.streaming.TileCache(192);
  this.heightStreamer = new ALand.runtime.streaming.TileStreamer({
    cache: this.heightCache,
    maxConcurrent: 4,
    decoder: ALand.runtime.streaming.decodeHeightmapPng
  });

  this.splatCache = new ALand.runtime.streaming.TileCache(192);
  this.splatStreamer = new ALand.runtime.streaming.TileStreamer({
    cache: this.splatCache,
    maxConcurrent: 4,
    decoder: ALand.runtime.streaming.decodeSplatmapPng
  });

  //Second splat WEIGHT half (slots 4..7). Present only when map.json declares a
  //`splat2` source; otherwise these stay idle and slots 4..7 are empty everywhere.
  this.splat2Cache = new ALand.runtime.streaming.TileCache(192);
  this.splat2Streamer = new ALand.runtime.streaming.TileStreamer({
    cache: this.splat2Cache,
    maxConcurrent: 4,
    decoder: ALand.runtime.streaming.decodeSplatmapPng
  });

  //Splat INDEX halves — the material id behind each weight slot, per texel. This is
  //what lifts the old eight-materials-per-MAP ceiling to eight-per-TEXEL. Absent from
  //maps written before the format gained them; _legacyIndexTextures then synthesizes a
  //constant pair from layers[0].channelMap, which reproduces the old global mapping
  //exactly, so no project needs migrating on disk.
  this.splatIdxCache = new ALand.runtime.streaming.TileCache(192);
  this.splatIdxStreamer = new ALand.runtime.streaming.TileStreamer({
    cache: this.splatIdxCache,
    maxConcurrent: 4,
    decoder: ALand.runtime.streaming.decodeSplatmapPng
  });
  this.splatIdx2Cache = new ALand.runtime.streaming.TileCache(192);
  this.splatIdx2Streamer = new ALand.runtime.streaming.TileStreamer({
    cache: this.splatIdx2Cache,
    maxConcurrent: 4,
    decoder: ALand.runtime.streaming.decodeSplatmapPng
  });

  this.materialLibrary = null;
  //Legacy fallback only: the eight global slot→material ids from layers[0].channelMap,
  //255 = unassigned. Null once a map ships real index tiles.
  this._legacyIds = null;
  this._legacyIdxTex = null;
  this._legacyIdxTex2 = null;
  this._materialsReady = false;   //true once materialLibrary.load() resolves
  this.onMaterialsReady = null;   //editor hook: re-fold the texture stack once PBR maps exist
  //The same event as a PROMISE, for the callers onMaterialsReady's single slot cannot serve
  //(see where it is assigned). Null in a world with no materials at all.
  this.materialsReady = null;

  //Render-node LOD range. Nodes are quadtree squares; lod >= 0 nodes map
  //1:1 onto streamed tiles, NEGATIVE lods are sub-tile nodes that render a
  //sub-region of their LOD-0 tile with the same shared patch grid — that's
  //how near-field vertex spacing gets below one heightmap texel (where
  //material displacement supplies the detail). minLod -4 + the 128 grid →
  //~0.06m spacing underfoot with the 256-unit tiles.
  this.minLod = (opts.minLod !== undefined) ? opts.minLod : -4;

  //Distance bands for node-LOD selection. Index i = max distance for node
  //lod (minLod + i); beyond the last band falls to maxLod. Geometric 2×
  //ramp: each ring renders roughly constant on-screen triangle density,
  //instead of the old flat bands that spent 131k-tri patches on the horizon.
  //Base 40 (was 24): the tighter ramp put every morph zone within arm's
  //reach, so the LOD transitions read as a shimmer/wave directly in front
  //of the camera. The 20m band was PREPENDED for minLod -4 — prepending
  //confines the extra density to a ~20m disc instead of shifting the whole
  //ladder one step finer (which would ~4x the total triangle count).
  //One band MORE than the render-lod count on purpose. lodForDistance returns
  //lodBands.length when it saturates, and a node in that saturating ring never
  //gets a stage-2 morph band — it renders permanently collapsed onto its
  //parent's grid, and pops when you walk into a real band. The extra 5120 keeps
  //the saturation point outside any world this default is plausible for.
  this.lodBands = opts.lodBands || [20, 40, 80, 160, 320, 640, 1280, 2560, 5120];

  //Distance fades, as [start, end] metres or null for "derive from the world"
  //(_defaultFades, resolved once the material library exists). Authored values
  //win outright and are never rescaled.
  this._fadeOpts = {
    detail: opts.detailFade || null,
    repeat: opts.repeatFade || null,
    pom:    opts.pomFade    || null
  };
  this._fades = null;

  //Decay time (ms) for the spawn-collapse morph floor on late LOD splits —
  //see the reconcile block in tick() and u_morphFloor in terrain.vert.
  this.morphCatchupMs = opts.morphCatchupMs || 350;

  //How far any drawn patch's morphT may drift from what the sun cascades rasterized before
  //they are re-rendered. See the drift gate at the end of tick().
  //
  //It buys a HEIGHT error, not a look: the surface the shadow map holds differs from the one
  //being drawn by roughly this fraction of the this-lod/parent-lod height difference, which
  //is centimetres for the coarse patches a high camera draws. 0 re-renders the terrain
  //cascades on any movement at all (correct, and no more expensive than ground level already
  //is); 1 is the pre-2026-09-02 behaviour, i.e. the gate off.
  this.shadowMorphEps = (opts.shadowMorphEps !== undefined) ? opts.shadowMorphEps : 0.02;

  this.patches = [];
  this.patchPool = [];

  this._tmpCamPos = new THREE.Vector3();
  this._lastCamPos = new THREE.Vector3();
  this._motionFactor = 0;
  this._motionInitialized = false;

  this._ready = false;

  //Editor (Phase E) state: tileIds of height tiles that have been mutated by a
  //brush since last clearModified(). Keyed as integer tileIds; per-source
  //separation arrives when splat painting lands (Phase E.3).
  this._modifiedHeightTiles = new Set();

  //Editor (Phase E) edit journal — the authoritative, resolution-independent
  //record of every brush edit this session, expressed at LOD-0 texel
  //granularity. Map<lod0TileId, {x, y, w, h, vals:Map<texelIndex, deltaHeight>}>.
  //Stored as DELTAS (added on top of whatever the streamed tile's real base is),
  //not absolutes: when you paint a hill from a distance the LOD-0 tile isn't
  //cached, so we don't yet know its true height — but an additive sculpt's delta
  //is base-independent, so it lands correctly the moment the real tile decodes
  //in. The BrushEngine records into it; _applyHeightJournalToTile re-applies it
  //to any tile entering the cache, so edits survive streaming + LRU eviction at
  //every LOD (no more snap-back/tear over a hill painted from afar). LOD 0 is the
  //saved source; coarser tiles take the BOX-FILTERED deltas (the shared
  //tileMath.boxFilterDeltasToTile derivation — see _applyHeightJournalToTile).
  this._heightJournal = new Map();

  var self = this;
  //Re-apply overlapping journal edits to every tile the streamer decodes.
  this.heightStreamer.onTileLoaded = function(tile){ self._applyHeightJournalToTile(tile); };
  //Drop the editor's pristine-base snapshot with its tile: a re-stream decodes
  //pristine disk data again and _applyHeightJournalToTile re-captures it before
  //any mutation, so keeping the old snapshot would only leak memory. The height
  //journal itself must SURVIVE eviction — that's its whole purpose.
  this.heightCache.onEvict = function(id){ if(self._compBase) delete self._compBase[id]; };
  if(this.mapUrl){
    fetch(this.mapUrl)
      .then(function(r){
        if(!r.ok) throw new Error('HTTP ' + r.status + ' for ' + self.mapUrl);
        return r.json();
      })
      .then(function(json){ self._onMapLoaded(json); })
      ['catch'](function(err){
        console.error('[a-land] failed to load map.json (' + self.mapUrl + '):', err.message);
      });
  } else {
    console.warn('[a-land] TerrainDirector created with no map URL');
  }
};

ALand.runtime.director.TerrainDirector.prototype._onMapLoaded = function(mapJson){
  var v = ALand.core.validateMap(mapJson);
  if(!v.valid){
    console.error('[a-land] map.json validation errors:', v.errors);
    return;
  }
  v.warnings.forEach(function(w){ console.warn('[a-land]', w); });

  this.mapJson = mapJson;
  this.heightSource = mapJson.sources && mapJson.sources.height;
  this.splatSource  = mapJson.sources && mapJson.sources.splat;
  this.splat2Source = mapJson.sources && mapJson.sources.splat2;
  this.splatIdxSource  = mapJson.sources && mapJson.sources.splatIdx;
  this.splatIdx2Source = mapJson.sources && mapJson.sources.splatIdx2;

  if(!this.heightSource){
    console.warn('[a-land] map.json has no "height" source; nothing to render');
    return;
  }

  this._ready = true;
  //As early as the renderer allows; tick() retries if it is not up yet.
  this._ensureTileArrays();
  console.info('[a-land] map.json loaded; world ' + mapJson.bounds.size + ', heightMaxLod ' + this.heightSource.maxLod + (this.splatSource ? ', splat present' : ', no splat'));

  //The map is the only thing that knows what this world's sun, lights and LOD ladder are, and
  //the director is the only thing that fetches it — but authoring SCENE CONTENT from a
  //fetch callback is the component's job, not the director's. So publish the moment, in the
  //same one-assignable-callback style as onMaterialsReady below. Fired once, after `_ready`,
  //so a consumer can query the director immediately.
  if(this.onMapReady){
    try { this.onMapReady(mapJson); }
    catch(e){ console.error('[a-land] onMapReady handler failed:', e); }
  }

  //An exported light bake, if the map carries one. No-op in the editor (which pushes the
  //live bake through setLightingBake) and no-op for any map that was never light-exported.
  if(mapJson.lighting) this.adoptExportedLighting();

  //Kick off material library load. Raise the material-array anisotropy cap to the
  //GPU's real max (16 on modern desktop parts) instead of the hard-coded 8, so
  //grazing-angle ground (cliff faces, distant terrain) stays crisp. Guarded — if the
  //renderer isn't up yet the library keeps its safe default (see _makeArrayTex).
  if(mapJson.materials && mapJson.materials.length > 0){
    var _r = this.sceneEl && this.sceneEl.renderer;
    if(_r && _r.capabilities && _r.capabilities.getMaxAnisotropy){
      ALand.runtime.MaterialLibrary._maxAnisotropy = _r.capabilities.getMaxAnisotropy();
    }
    //The renderer decides which GPU format a compiled world's KTX2 arrays transcode to (BC7,
    //ASTC, ETC2 — see MaterialKTX2.pickFormat).
    if(_r) ALand.runtime.MaterialLibrary._renderer = _r;
    var base = this.mapUrl.replace(/[^/]*$/, '');
    //mapJson.materialArrays exists only in a compiled world whose compile found a KTX tool.
    this.materialLibrary = new ALand.runtime.MaterialLibrary(mapJson.materials, base,
                                                             { arrays: mapJson.materialArrays || null });
    var self = this;
    //RETAINED, not just chained. `onMaterialsReady` below is a single ASSIGNABLE slot — the
    //editor owns it — so a second party that needs to know when the PBR maps exist cannot
    //use it without stomping the first. A build's road strips are exactly that second party
    //(they pull their textures out of this library, and ObjectScene may well finish loading
    //GLBs before the material images land), so keep the promise: any number of callers can
    //await it, and one that arrives late still resolves immediately.
    this.materialsReady = this.materialLibrary.load().then(function(){
      //Maps written before per-texel indices carry the slot→material mapping ONCE, in
      //layers[0].channelMap, and it applies to the whole world. Resolve it to ids now so
      //_legacyIndexTextures can hand the shader a constant index pair — the per-texel path
      //then renders those maps byte-identically to the old eight-global-channel shader.
      if(!self.splatIdxSource) self._buildLegacyIds(mapJson);
      //Push materials onto any patches already created (e.g., from earlier ticks).
      for(var i = 0; i < self.patches.length; i++){
        self.patches[i].setMaterials(self.materialLibrary);
      }
      //Maps may load AFTER the editor's first texture recompute (image fetch is slow),
      //which would have early-returned on !ready and not re-fired — notify so the stack
      //re-folds now that the PBR layers exist.
      self._materialsReady = true;
      if(self.onMaterialsReady) self.onMaterialsReady();
    })['catch'](function(err){
      console.error('[a-land] MaterialLibrary load failed:', err.message);
    });
  }

  //LAST: the derived fades read both the world size and the material tiling, and tiling is
  //filled in the MaterialLibrary CONSTRUCTOR (not in load()), so everything they need exists
  //by here even though no texture has been fetched yet.
  this._refreshFades();
};

//--- legacy (pre-index-tile) splat maps --------------------------------------
//Older maps declare no splatIdx source: every texel on the world shares one slot→material
//mapping, layers[0].channelMap. Resolve it to eight material ids (255 = unassigned) and
//publish it as a 1x1 index texture pair. The shader derives index texel coordinates from
//each index texture's OWN size, so a 1x1 tile yields the same ids for every fragment —
//which is precisely the old behaviour, at the cost of four bytes.
ALand.runtime.director.TerrainDirector.prototype._buildLegacyIds = function(mapJson){
  if(!mapJson.layers || mapJson.layers.length === 0) return;
  if(mapJson.layers.length > 1){
    console.warn('[a-land] map declares ' + mapJson.layers.length +
      ' splat layers; only layers[0].channelMap is honored at runtime');
  }
  var chans = ['r', 'g', 'b', 'a', 'r2', 'g2', 'b2', 'a2'];
  var l = mapJson.layers[0], ids = new Uint8Array(8), any = false;
  for(var c = 0; c < 8; c++){
    ids[c] = 255;
    var matName = l.channelMap && l.channelMap[chans[c]];
    if(!matName) continue;
    var idx = this.materialLibrary.getIndex(matName);
    if(idx === undefined) continue;
    if(idx > 254){
      console.warn('[a-land] legacy channelMap.' + chans[c] + ' → material index ' + idx +
        ' exceeds the 254-id splat range; channel dropped');
      continue;
    }
    ids[c] = idx; any = true;
  }
  if(!any) return;
  this._legacyIds = ids;
  console.info('[a-land] no splatIdx source; synthesizing constant material indices from ' +
               'layers[0].channelMap (' + Array.prototype.join.call(ids, ',') + ')');
};

//The 1x1 constant index textures for the legacy path, built on first use. Returns
//{idx, idx2} of THREE.DataTextures, or null when the map has real index tiles (or no
//usable channelMap, in which case every slot is empty and the shader draws the fallback).
ALand.runtime.director.TerrainDirector.prototype._legacyIndexTextures = function(){
  if(!this._legacyIds) return null;
  if(!this._legacyIdxTex){
    this._legacyIdxTex  = ALand.runtime.director.TerrainDirector._mkIdxTexture(this._legacyIds.slice(0, 4));
    this._legacyIdxTex2 = ALand.runtime.director.TerrainDirector._mkIdxTexture(this._legacyIds.slice(4, 8));
  }
  return {idx: this._legacyIdxTex, idx2: this._legacyIdxTex2};
};

//--- THE TILE ARRAYS ------------------------------------------------------------------------
//
//Two sampler2DArrays replace eleven sampler2Ds: heights (self/parent/grandparent), and splats:
//WEIGHTS (this tile's two halves and its parent's two) beside INDICES (the same four). Weights and
//ids are both RGBA8 at one size, and the shader reads ids with texelFetch alone, which ignores the
//array's filter, so they share one array and one texture unit.
//Read TileTextureArray.js for why. What matters here is the ownership:
//
//  heightCache                        -> the height array
//  splatCache + splat2Cache + splatIdxCache + splatIdx2Cache -> ONE splat array, SHARED
//
//⚠ THE SHARING IS NOT AN OPTIMISATION, IT IS THE REQUIREMENT. The shader gathers slots 0-3
//and 4-7 of the same texel in one function; they have to be two layers of ONE array or they
//would be two samplers again and the whole exercise buys nothing. So all four caches allocate
//out of one array, each clearing a recycled layer to its OWN empty (TileCache.emptyFill).
//
//Reserved layers stand in for what used to be a null or 1x1 binding:
//  0         -> all zero. "This patch has no splat tile", which still sums to zero weight and
//               still drives terrain.frag's u_fallbackColor path, exactly as an unbound
//               sampler used to.
//  1         -> all 255. Every slot empty, so the shader's `id >= u_materialCount` guard
//               fires. Reading an UNBOUND index sampler gives zero, which is material 0 --
//               a real material, painted over the whole tile. That is why this exists.
//  2, 3      -> the legacy constant pair from layers[0].channelMap, for maps written before
//               per-texel indices. A 1x1 source blitted into a full-size layer IS the
//               constant expansion; no special case needed (see TileTextureArray.blit).
var TILE_LAYER_EMPTY = 0;        //heights and weights: zero
var TILE_LAYER_NO_IDS = 1;       //ids: 255, every slot empty
var TILE_LAYER_LEGACY = 2;
var TILE_LAYER_LEGACY2 = 3;
var TILE_LAYERS_RESERVED = 4;    //of the splat array

ALand.runtime.director.TerrainDirector.prototype._ensureTileArrays = function(){
  if(this._tileArrays) return this._tileArrays;

  //⚠⚠ FAILING HERE MUST BE LOUD. Without these arrays every patch falls back to layer 0 --
  //the reserved ZERO layer -- so the terrain renders DEAD FLAT at u_verticalOffset while
  //tile.data stays perfectly correct, which means the navmesh, getHeightAt and every placed
  //object sit at the right height above a floor 200 m below them. It reads as "the terrain
  //is mysteriously low", not as an error, and it cost a round trip to find because this
  //function used to return null without a word. It is retried every tick, so the warning is
  //latched to once per reason.
  var why = null;
  var renderer = this.sceneEl && this.sceneEl.renderer;
  if(!renderer) why = 'no renderer yet (retrying)';
  else if(!this.heightSource) why = 'map.json declares no height source';
  else if(!ALand.runtime.streaming.TileTextureArray) why = 'TileTextureArray.js was not loaded — check the <script> list (make-combined.py, editor/src/compile.js RUNTIME_JS, and every hand-written page)';
  else if(typeof THREE === 'undefined' || !THREE.WebGLArrayRenderTarget) why = 'this three build has no WebGLArrayRenderTarget';
  if(why){
    if(this._tileArrayWhy !== why){
      this._tileArrayWhy = why;
      //"no renderer yet" is the ordinary startup state for one or two ticks; everything else
      //means the terrain will never come up.
      if(why.indexOf('retrying') === -1){
        console.error('[a-land] tile texture arrays NOT built: ' + why
                    + ' — the terrain will render FLAT at its vertical offset.');
      }
    }
    return null;
  }
  var TTA = ALand.runtime.streaming.TileTextureArray;

  //Every source in every world a-land has written is 256 texels square, and the shader
  //derives its own texel size from textureSize() rather than trusting this -- but an array
  //has ONE size for all its layers, so a world whose splat tiles disagreed with its height
  //tiles would need two arrays. Take each family's own declared size.
  var hN = this.heightSource.tileSize | 0;
  var sN = ((this.splatSource && this.splatSource.tileSize) || hN) | 0;
  if(!(hN > 0) || !(sN > 0)){
    console.error('[a-land] tile texture arrays NOT built: height/splat sources declare no '
                + 'tileSize (' + hN + '/' + sN + ') — the terrain will render FLAT.');
    return null;
  }
  //⚠ THE INDEX ARRAY IS SIZED FROM THE WEIGHT SOURCE, not from splatIdxSource. Every world
  //a-land has written agrees at 256, and the shader still derives iScale from the two arrays'
  //own textureSize so a genuine mismatch stays correct -- but a COARSER index tile now gets
  //nearest-upscaled into a full-size layer as it is copied in, which for an integer ratio
  //replicates each id exactly and is therefore the same lookup. It is not the same for a
  //non-integer ratio; bake index tiles at the weight tiles' size.

  var cap = this.heightCache.maxEntries;

  //⚠ AND A THROW IN HERE MUST NOT KILL THE TICK. This runs from tick(), ahead of the
  //reconcile, so an exception allocating a render target (out of VRAM, a driver refusing a
  //format) would take the whole terrain loop down every frame and bury the real message
  //under it. Report it once and carry on flat, which is at least diagnosable.
  try {
  var heights = new TTA({
    renderer: renderer, name: 'height', width: hN, height: hN,
    capacity: cap, reserved: 1, emptyFill: [0, 0, 0, 0],
    format: THREE.RedFormat, type: THREE.FloatType,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
  });
  //LinearFilter for the weights: the shader reconstructs bilinear itself with texelFetch, but
  //it also takes ONE filtered tap as an early-out for the empty upper half, and that tap
  //wants real filtering.
  //⚠ THE IDS IN THE SAME ARRAY MUST NEVER BE FILTERED, AND NOT NEGOTIABLE. mix(id 3, id 7, 0.5)
  //is 5, an unrelated material. texelFetch bypasses the filter outright, so the shader reads id
  //layers with nothing else; tests/test-splat-index/check-invariants.js holds it to that.
  var splats = new TTA({
    renderer: renderer, name: 'splat', width: sN, height: sN,
    capacity: cap * 4, reserved: TILE_LAYERS_RESERVED, emptyFill: [0, 0, 0, 0],
    format: THREE.RGBAFormat, type: THREE.UnsignedByteType,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
  });

  //⚠ A DEVICE MAY OFFER FEWER LAYERS THAN WE ASKED FOR (ES3 guarantees only 256; the shared
  //splat array wants 772, and Direct3D 11 and every desktop driver offer 2048). TileTextureArray clamps; if it did, bring the caches down to
  //match, or the LRU would keep asking for a layer that cannot exist and thrash every frame
  //on a full working set.
  function fit(arr, caches, reserved){
    var per = Math.floor((arr.depth - reserved) / caches.length);
    for(var i = 0; i < caches.length; i++){
      if(caches[i].maxEntries > per) caches[i].maxEntries = per;
      caches[i].array = arr;
    }
  }
  fit(heights, [this.heightCache], 1);
  fit(splats, [this.splatCache, this.splat2Cache, this.splatIdxCache, this.splatIdx2Cache], TILE_LAYERS_RESERVED);
  this.splatIdxCache.emptyFill = this.splatIdx2Cache.emptyFill = [1, 1, 1, 1];   //255 = every slot empty

  //The reserved constants. Weights zero; ids all-255.
  heights.fill(TILE_LAYER_EMPTY, 0, 0, 0, 0);
  splats.fill(TILE_LAYER_EMPTY, 0, 0, 0, 0);
  splats.fill(TILE_LAYER_NO_IDS, 1, 1, 1, 1);

  this._tileArrays = {height: heights, splat: splats};
  this._legacyLayersWritten = false;

  //⚠⚠ TILES ALREADY IN THE CACHES GET LAYERS NOW. Streaming begins at map load; this cannot,
  //because it needs a renderer. Everything that arrived in that gap is resident with no
  //layer, which reads as the reserved ZERO layer -- flat ground, at full CPU-side accuracy,
  //so the navmesh is right and only the picture is wrong. See TileCache.adoptArray.
  var adopted = this.heightCache.adoptArray(heights)
              + this.splatCache.adoptArray(splats)
              + this.splat2Cache.adoptArray(splats)
              + this.splatIdxCache.adoptArray(splats)
              + this.splatIdx2Cache.adoptArray(splats);
  if(adopted) console.info('[a-land] tile arrays built after ' + adopted
                         + ' tiles were already resident; adopted them.');
  } catch(e){
    this._tileArrays = null;
    if(!this._tileArrayThrew){
      this._tileArrayThrew = true;
      console.error('[a-land] tile texture arrays could not be built — the terrain will '
                  + 'render FLAT at its vertical offset.', e);
    }
    return null;
  }
  //Patches built before the renderer existed are already in the scene with null arrays.
  for(var i = 0; i < this.patches.length; i++) this.patches[i].setTileArrays(this._tileArrays);
  for(var j = 0; j < this.patchPool.length; j++) this.patchPool[j].setTileArrays(this._tileArrays);
  return this._tileArrays;
};

//Blit the legacy constant pair into its reserved layers, once, when the channelMap is known
//(which is after the material library resolves, not at map load).
ALand.runtime.director.TerrainDirector.prototype._ensureLegacyLayers = function(){
  var a = this._tileArrays;
  if(!a || this._legacyLayersWritten) return;
  var legacy = this._legacyIndexTextures();
  if(!legacy) return;
  a.splat.blit(TILE_LAYER_LEGACY,  legacy.idx);
  a.splat.blit(TILE_LAYER_LEGACY2, legacy.idx2);
  this._legacyLayersWritten = true;
};

//The index LAYERS behind one cached splat tile. It makes the same three-way choice the old
//texture-returning version did: this tile's own authored ids, else the legacy global
//mapping, else all-empty. The EDITOR authors real per-texel indices into these caches even
//for a project that has none on disk, which is why "has its own" is asked first.
ALand.runtime.director.TerrainDirector.prototype._idxLayersFor = function(tileIdInt){
  if(!this._tileArrays || !this.splatIdxCache) return {idx: TILE_LAYER_NO_IDS, idx2: TILE_LAYER_NO_IDS};
  var a = this.splatIdxCache.get(tileIdInt);
  if(a && a.layer >= 0){
    var b = this.splatIdx2Cache.get(tileIdInt);
    return {idx: a.layer, idx2: (b && b.layer >= 0) ? b.layer : TILE_LAYER_NO_IDS};
  }
  this._ensureLegacyLayers();
  if(this._legacyLayersWritten) return {idx: TILE_LAYER_LEGACY, idx2: TILE_LAYER_LEGACY2};
  return {idx: TILE_LAYER_NO_IDS, idx2: TILE_LAYER_NO_IDS};
};

//Index textures are only ever read with texelFetch, so filtering is moot — but Nearest is
//the honest declaration, and it keeps a driver from ever sampling a lerped material id.
//Static, not a bare function: this file is concatenated into one bundle (make-combined.py).
ALand.runtime.director.TerrainDirector._mkIdxTexture = function(bytes){
  var t = new THREE.DataTexture(bytes, 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.minFilter = THREE.NearestFilter; t.magFilter = THREE.NearestFilter;
  t.wrapS = THREE.ClampToEdgeWrapping; t.wrapT = THREE.ClampToEdgeWrapping;
  t.generateMipmaps = false; t.colorSpace = THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

//(_idxTexturesFor and _emptyIdxTexture lived here. Both are gone: the three-way choice they
//made -- this tile's own authored ids, else the legacy global mapping, else all-empty -- is
//now _idxLayersFor's, and the two constants they synthesized as 1x1 textures are reserved
//LAYERS of the index array, written once at birth. See _ensureTileArrays.)

//Resolve a project-relative path (a sidecar .bin, .json, whatever) against map.json's own
//location. Everything a map points at is relative to the map, which is what lets a project
//folder be copied or served from any prefix — including a static dist/ build — without a
//single URL being rewritten.
ALand.runtime.director.TerrainDirector.prototype._urlForFile = function(rel){
  return (this.mapUrl || '').replace(/[^/]*$/, '') + rel;
};

ALand.runtime.director.TerrainDirector.prototype._urlForTile = function(sourceName, lod, x, y){
  var src = this.mapJson.sources[sourceName];
  //A dist build appends a ?b=<buildId> cache-buster to the template; `replace` leaves any
  //query suffix alone, and TileStreamer keys by tileId rather than URL, so it rides through.
  return this._urlForFile(src.url
    .replace('{lod}', lod)
    .replace('{x}', x)
    .replace('{y}', y));
};

ALand.runtime.director.TerrainDirector.prototype._acquirePatch = function(){
  if(this.patchPool.length > 0){
    var p = this.patchPool.pop();
    this.patches.push(p);
    p.setVisible(true);
    p.setTileArrays(this._tileArrays);
    if(this.materialLibrary && this.materialLibrary.ready){
      p.setMaterials(this.materialLibrary);
    }
    this._applyLightingUniforms(p.material);
    return p;
  }
  var self = this;
  var patch = new ALand.runtime.CDLODPatch(function(){
    var m = new ALand.runtime.TerrainMaterial({materialExtensions: self.materialExtensions});
    return m.material;
  });
  this.parentObject3D.add(patch.mesh);
  this.patches.push(patch);
  patch.setTileArrays(this._tileArrays);
  if(this.materialLibrary && this.materialLibrary.ready){
    patch.setMaterials(this.materialLibrary);
  }
  this._applyLightingUniforms(patch.material);
  return patch;
};

//--- baked lighting (LightBake round 2) --------------------------------------
//The bake's terrain surface field, uploaded as two world-space textures and pushed at
//every patch material (each patch owns its own material instance, and a patch acquired
//later must not come back unlit — hence the call in _acquirePatch too).
//
//  lightTex  R=AO, G/B=bent normal XZ, A=sky visibility  → occludes the LIVE sky/ambient
//  lightGI   RGB=baked irradiance (sqrt-encoded)         → adds what the runtime can't make
//
//Pass null to clear. The textures are LINEAR-filtered and clamped: the bake's texel grid
//is coarser than the terrain's, and we want its shadows soft rather than blocky.
ALand.runtime.director.TerrainDirector.prototype.setLightingBake = function(bake){
  this._lightingBake = bake || null;

  var S = bake && bake.surface;
  if(S && S.n >= 2){
    var n = S.n | 0;
    var E = ALand.runtime.terrain.LightTileExport;
    var range = S.irradianceRange || 64;
    var texA = new Uint8Array(n * n * 4), texB = new Uint8Array(n * n * 4);
    for(var i = 0; i < n * n; i++){
      var o = i * 4;
      texA[o]     = Math.max(0, Math.min(255, Math.round(S.ao[i] * 255)));
      texA[o + 1] = E ? E.encode.sn8(S.bentX[i]) : 128;
      texA[o + 2] = E ? E.encode.sn8(S.bentZ[i]) : 128;
      texA[o + 3] = Math.max(0, Math.min(255, Math.round(S.skyVis[i] * 255)));
      texB[o]     = E ? E.encode.irrByte(S.irrR[i], range) : 0;
      texB[o + 1] = E ? E.encode.irrByte(S.irrG[i], range) : 0;
      texB[o + 2] = E ? E.encode.irrByte(S.irrB[i], range) : 0;
      texB[o + 3] = 255;
    }
    //The surface field is cell-centred (LightTileExport._sample uses wx/worldX*n - 0.5),
    //which is exactly how a DataTexture samples — so no frame offset here.
    this._setLightSurfaceTextures(texA, texB, n, n, range, [S.worldX, S.worldZ], null);
  } else {
    this._setLightSurfaceTextures(null, null, 0, 0, 0, null, null);
  }

  //The bake's OTHER half: objects sample the probe grid per fragment (ObjectMaterial's
  //SH-L1 slice atlas). Terrain reads the surface tiles above; objects read the volume —
  //same bake, two consumers, so a house lit by a baked area light gets the light on the
  //side that faces it, and the shadow it casts on the ground agrees with the shadow on
  //its own wall.
  if(ALand.runtime.ObjectMaterial){
    ALand.runtime.ObjectMaterial.setProbeVolume(bake || null);
    if(bake && bake.groundAlbedo) ALand.runtime.ObjectMaterial.setGroundAlbedo(bake.groundAlbedo);
  }
  //Each placed object's OWN sky (LightBake objectSky), keyed by instance id — the same shape the
  //disk path reads from lighting-objects.json, so the editor and a build agree.
  var OS = bake && bake.objectSky, table = null;
  if(OS && OS.ids && OS.vis){
    table = {heights: OS.heights, byId: {}};
    for(var k = 0; k < OS.ids.length; k++){
      if(OS.ids[k] == null) continue;
      table.byId[OS.ids[k]] = [OS.vis[k * 3], OS.vis[k * 3 + 1], OS.vis[k * 3 + 2], OS.bottom[k], OS.height[k]];
    }
  }
  this._setObjectSky(table);
  //...and the same sky for MOVING receivers (an avatar): the sky volume, encoded exactly as a build
  //ships it (LightBake is always present where a live bake is).
  var LB = ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
  var enc = (bake && bake.skyVolume && LB && LB.encodeSkyVolume) ? LB.encodeSkyVolume(bake.skyVolume) : null;
  this._setSkyVolume(enc ? enc.manifest : null, enc ? enc.bytes : null);
};

//THE SKY VOLUME (lighting-sky.bin / LightBake skyVolume): ObjectMaterial.setSkyVolume uploads it for
//every sunShadow material (characters). Held raw so the bake-preview toggle can take it away and
//give it back.
ALand.runtime.director.TerrainDirector.prototype._setSkyVolume = function(manifest, bytes){
  this._skyVolRaw = (manifest && bytes) ? {manifest: manifest, bytes: bytes} : null;
  this._pushSkyVolume();
};
ALand.runtime.director.TerrainDirector.prototype._pushSkyVolume = function(){
  var OM = ALand.runtime.ObjectMaterial, r = this._skyVolRaw;
  if(!OM || !OM.setSkyVolume) return;
  var live = this._lightingPreview !== false;
  OM.setSkyVolume(live && r ? r.manifest : null, live && r ? r.bytes : null);
};

//THE OBJECTS' OWN SKY (lighting-objects.json / LightBake objectSky): {heights, byId: {id: [skyBottom,
//skyMid, skyTop, bottomY, height]}}. Held here and read LAZILY by the instancer (_skyCache), which
//packs it per instance into the fade attribute for ObjectMaterial's alandSkyVisAt — so it does not
//matter whether the objects or the lighting arrive first. The bake-preview toggle switches it off
//with the rest of the baked lighting.
ALand.runtime.director.TerrainDirector.prototype._setObjectSky = function(table){
  this._objectSkyRaw = (table && table.byId) ? table : null;
  this._pushObjectSky();
};
ALand.runtime.director.TerrainDirector.prototype._pushObjectSky = function(){
  var live = this._lightingPreview !== false;
  this._objectSkyTable = live ? (this._objectSkyRaw || null) : null;
  this._objectSkyGen = (this._objectSkyGen | 0) + 1;
  var oi = this._objectInstancer;
  if(oi && oi.objectSkyChanged) oi.objectSkyChanged();
};

//Upload an already-encoded surface pair. The one place the light textures are created, so
//the in-memory bake (above) and the disk-fed path (below) cannot drift in filtering, in
//disposal, or in which uniforms get poked. `origin` is optional (defaults to the world
//frame). Pass nulls for texA/texB to clear.
ALand.runtime.director.TerrainDirector.prototype._setLightSurfaceTextures = function(texA, texB, w, h, range, extent, origin){
  if(this._lightTex){ this._lightTex.dispose(); this._lightTex = null; }
  if(this._lightGITex){ this._lightGITex.dispose(); this._lightGITex = null; }
  if(this._lightArray){ this._lightArray.dispose(); this._lightArray = null; }
  if(texA && texB && w >= 2){
    this._lightTex = this._makeLightTexture(texA, w, h);
    this._lightGITex = this._makeLightTexture(texB, w, h);
    this._buildLightArray(w, h || w);
    this._lightRange = range;
    this._lightExtent = extent;
    this._lightOrigin = origin || null;
  } else {
    this._lightOrigin = null;
  }
  this._applyLightingUniformsAll();
};

//Adopt a lighting bake from DISK, via a streaming/LightReader. The standalone-runtime twin
//of setLightingBake, for a dist build where the bake object no longer exists.
//
//Objects get the full-fidelity result: loadProbes() hands setProbeVolume the identical
//{probes,dims,bounds,stride} shape it takes from a live bake, so baked lighting on objects
//is byte-for-byte what the editor showed, with no shader work at all.
//
//Terrain gets ONE lod of the pyramid stitched into one world-space texture pair — the shape
//the shader already wants (a single world texture addressed by u_lightOrigin/u_lightExtent).
//WHICH lod is LightReader.stitchLod's call: the coarsest one that still carries the bake's own
//resolution, so a build shows what the editor showed. (Until 2026-10-06 this always took
//maxLod — 257 texels over a 4 km world, 16 m a texel, against the editor's 4 m: every dist
//build's lightmap was four times blurrier than the bake that wrote it.) Per-patch high-res
//light tiles are a later slice; u_lightExtent/u_lightOrigin already parameterise an
//arbitrary rectangle, so that is a uniform change with NO shader edit.
//
//Returns Promise<boolean> — true when something was adopted.

ALand.runtime.director.TerrainDirector.prototype.setLightingFromDisk = function(reader){
  var self = this;
  if(!reader || !reader.available) return Promise.resolve(false);
  var cfg = reader.cfg || {};
  var maxLod = (cfg.tiles && cfg.tiles.maxLod) || 0;
  var tileSize = (cfg.tiles && cfg.tiles.tileSize) || 0;
  var extent = (cfg.surface && cfg.surface.extent) || null;
  if(!tileSize || !extent) return Promise.resolve(false);

  //Probes first and independently: they are the bigger win and must not be lost if the
  //terrain stitch fails (a world with no written tiles is legal — everything open).
  //A LIVE BAKE ALWAYS WINS. In the editor this whole path fires at map load, so a user who
  //re-bakes while the fetch is still in flight would otherwise have their fresh result
  //clobbered seconds later by the stale one from disk. Both halves re-check on arrival.
  function superseded(){ return !!self._lightingBake; }

  //The objects' own sky, beside the probes and just as independent of the terrain stitch.
  if(cfg.objectSky && cfg.objectSky.file){
    fetch(this._urlForFile(cfg.objectSky.file)).then(function(r){ return r.ok ? r.json() : null; })
      .then(function(j){
        if(superseded() || !j || !j.byId) return;
        self._setObjectSky({heights: j.heights || null, byId: j.byId});
      })['catch'](function(){ /* absent → objects keep the terrain skyline */ });
  }

  //The sky volume (moving receivers), just as independent.
  if(cfg.skyVolume && cfg.skyVolume.file){
    fetch(this._urlForFile(cfg.skyVolume.file)).then(function(r){ return r.ok ? r.arrayBuffer() : null; })
      .then(function(buf){
        if(superseded() || !buf) return;
        self._setSkyVolume(cfg.skyVolume, new Uint8Array(buf));
      })['catch'](function(){ /* absent → characters keep the terrain skyline */ });
  }

  var probeStep = reader.loadProbes().then(function(vol){
    if(superseded()) return false;
    if(vol && ALand.runtime.ObjectMaterial) ALand.runtime.ObjectMaterial.setProbeVolume(vol);
    //Absent on a map written before 2026-10-06 → objects keep the default grey, as before.
    if(cfg.groundAlbedo && ALand.runtime.ObjectMaterial) ALand.runtime.ObjectMaterial.setGroundAlbedo(cfg.groundAlbedo);
    return !!vol;
  });

  var lod = ALand.runtime.streaming.LightReader.stitchLod(cfg);
  var span = tileSize * Math.pow(2, lod);
  var nx = Math.max(1, Math.ceil(extent[0] / span));
  var ny = Math.max(1, Math.ceil(extent[1] / span));
  //An unwritten tile at THIS lod is open by its own content (buildTile omits per tile), so
  //the prefill below is the right answer for it — no coarser-lod fallback is needed.
  var wrote = (cfg.tiles && cfg.tiles.wrote && cfg.tiles.wrote[lod]) || [];
  var have = {};
  for(var i = 0; i < wrote.length; i++) have[wrote[i][0] + '_' + wrote[i][1]] = true;

  var dec = ALand.runtime.streaming.decodePngRGBA;
  var jobs = [];
  for(var y = 0; y < ny; y++) for(var x = 0; x < nx; x++){
    if(!have[x + '_' + y]) continue;                     //unwritten → stays open, no fetch
    jobs.push({x: x, y: y});
  }

  var stitchStep = Promise.all(jobs.map(function(j){
    return Promise.all([
      fetch(self._urlForTile('light', lod, j.x, j.y)),
      fetch(self._urlForTile('lightGI', lod, j.x, j.y))
    ]).then(function(rs){
      if(!rs[0].ok) return null;
      return Promise.all([
        rs[0].arrayBuffer().then(function(b){ return dec(new Uint8Array(b)); }),
        rs[1].ok ? rs[1].arrayBuffer().then(function(b){ return dec(new Uint8Array(b)); }) : null
      ]).then(function(pair){ return {x: j.x, y: j.y, light: pair[0], gi: pair[1]}; });
    })['catch'](function(){ return null; });
  })).then(function(tiles){
    if(superseded()) return false;
    tiles = tiles.filter(Boolean);
    if(!tiles.length) return false;
    var t = tiles[0].light.w;                             //texels per tile, uniform
    if(t < 2) return false;

    //TILES OVERLAP BY ONE TEXEL. The export is EDGE-aligned — buildTile walks
    //step = span/(t-1), so texel 0 sits ON the tile's min edge and texel t-1 ON its max —
    //which means neighbouring tiles SHARE their boundary texel. Laying them out at stride
    //t would duplicate that column and stretch the atlas by one texel per tile. Stride
    //(t-1) overlaps them instead: the shared column gets written twice with byte-identical
    //values (guaranteed by the LOD-coherence rule, and asserted by the seam test), and the
    //atlas ends up with nx*(t-1)+1 distinct texels spanning the whole world edge to edge.
    var W = nx * (t - 1) + 1, H = ny * (t - 1) + 1;
    var texA = new Uint8Array(W * H * 4), texB = new Uint8Array(W * H * 4);
    //Unwritten regions must read as OPEN, not black — the missing-tile rule. Prefill
    //before blitting, or every gap in a sparsely-lit world becomes a dark square.
    //(255,128,128,255) is DEFAULT_OPEN encoded: ao 1, bent normal XZ (0,0) = straight up,
    //skyVis 1. (It wrote bentZ +1 once — a sideways normal, bentY 0 — see LightReader.)
    for(var p = 0; p < W * H; p++){
      var q = p * 4;
      texA[q] = 255; texA[q + 1] = 128; texA[q + 2] = 128; texA[q + 3] = 255;
      texB[q + 3] = 255;                                  //irradiance stays 0 = unlit
    }
    for(var k = 0; k < tiles.length; k++){
      var tl = tiles[k], src = tl.light.data, sgi = tl.gi && tl.gi.data;
      var ox = tl.x * (t - 1), oy = tl.y * (t - 1);
      for(var ty = 0; ty < t; ty++){
        if(oy + ty >= H) break;
        var dst = ((oy + ty) * W + ox) * 4, so = (ty * t) * 4;
        var run = Math.min(t, W - ox) * 4;
        texA.set(src.subarray(so, so + run), dst);
        if(sgi) texB.set(sgi.subarray(so, so + run), dst);
      }
    }

    //FRAME CORRECTION. The atlas is edge-aligned (texel i at world i*span/(t-1)); a
    //DataTexture samples cell-centred (texel i at origin + (i+0.5)*E/W). Solving for the
    //two to coincide gives a half-texel-outward origin and a one-texel-wider extent:
    //  origin = -0.5*cover/(W-1),  E = cover*W/(W-1)   where cover = the world span
    //Without this the whole lightmap sits up to half a coarse texel off — metres at the
    //top of the pyramid — and the disk build would look subtly misaligned against the
    //editor for no visible reason.
    var coverX = nx * span, coverZ = ny * span;
    var ox2 = -0.5 * coverX / (W - 1), oz2 = -0.5 * coverZ / (H - 1);
    var range = (cfg.giTiles && cfg.giTiles.irradianceRange) || 64;
    self._setLightSurfaceTextures(texA, texB, W, H, range,
      [coverX * W / (W - 1), coverZ * H / (H - 1)], [ox2, oz2]);
    return true;
  });

  return Promise.all([probeStep, stitchStep]).then(function(r){ return r[0] || r[1]; });
};

//The horizon map: the terrain's sun shadow, uploaded once and then good for every
//hour of every day. `atlas` is a HorizonShadow.buildAtlas result, stamped by the
//caller with the world extent it was baked over (worldX/worldZ metres).
//
//Half-float, not full float: WebGL2 filters R16F in core, while linear filtering of
//R32F needs OES_texture_float_linear — and we NEED the filtering (a nearest-sampled
//horizon map shows its bake texels as blocky shadow edges). Half-float's ~0.0005 rad
//of precision near 1 rad is an order of magnitude finer than u_horizonSoft, so the
//smoothstep can't see the quantization.
ALand.runtime.director.TerrainDirector.prototype.setHorizonShadow = function(atlas, opts){
  if(this._horizonTex){ this._horizonTex.dispose(); this._horizonTex = null; }
  this._horizonAtlas = null;
  opts = opts || {};
  if(opts.soft != null) this._horizonSoft = opts.soft;

  if(atlas && atlas.data && atlas.texW > 0 && atlas.texH > 0){
    var half = THREE.DataUtils && THREE.DataUtils.toHalfFloat;
    if(!half){
      console.warn('[TerrainDirector] THREE.DataUtils.toHalfFloat missing — sun shadows disabled');
    } else {
      var src = atlas.data, dst = new Uint16Array(src.length);
      for(var i = 0; i < src.length; i++) dst[i] = half(src[i]);
      var t = new THREE.DataTexture(dst, atlas.texW, atlas.texH, THREE.RedFormat, THREE.HalfFloatType);
      t.minFilter = THREE.LinearFilter;
      t.magFilter = THREE.LinearFilter;
      t.wrapS = THREE.ClampToEdgeWrapping;
      t.wrapT = THREE.ClampToEdgeWrapping;
      t.generateMipmaps = false;
      t.colorSpace = THREE.NoColorSpace;      //these are radians, not colour
      t.needsUpdate = true;
      this._horizonTex = t;
      this._horizonAtlas = atlas;
    }
  }
  this._applyLightingUniformsAll();
  //Objects stand on this terrain and are shadowed by its ridges exactly as the ground is —
  //so they read the same atlas. Without this an object in a valley shadow stays in full sun
  //and floats visually out of the scene. The Preview toggle has to reach them too, or turning
  //it off leaves the objects shadowed and the ground under them lit — which is a worse lie
  //than either state on its own.
  this._pushHorizonToObjects();
};

ALand.runtime.director.TerrainDirector.prototype._pushHorizonToObjects = function(){
  if(!ALand.runtime.ObjectMaterial) return;
  var live = (this._horizonPreview !== false) ? this._horizonTex : null;
  ALand.runtime.ObjectMaterial.setHorizonShadow(live, this._horizonAtlas, this._horizonSoft);
};

//Show/hide the sun shadow without discarding the bake (the panel's Preview checkbox).
ALand.runtime.director.TerrainDirector.prototype.setHorizonShadowPreview = function(on){
  this._horizonPreview = !!on;
  this._applyLightingUniformsAll();
  this._pushHorizonToObjects();
};

//--- the objects' sun shadow: cascaded EVSM (runtime/terrain/TerrainSunCSM.js) ----------
//
//Created on the first tick that has a renderer, because it allocates render targets. The
//director owns it for the same reason it owns the horizon map: it is the only thing that
//sees the camera, the scene and every terrain material at once.

//The sun is whatever DIRECTIONAL light is in the scene — a-land never authors one (the
//editor declares #aland-sun, a runtime scene might get one from a-starry-sky), and
//LightInstancer only ever builds point/spot/rect, so a directional light can only BE the
//sun. Index 0 matters: the cascades are fitted to one direction, and terrain.frag applies
//them to directionalLights[0] only. Three collects lights in traversal order, so the FIRST
//one found here is the one the shader will call index 0.
ALand.runtime.director.TerrainDirector.prototype._findSun = function(){
  var found = null;
  var root = this.sceneEl && this.sceneEl.object3D;
  if(!root) return null;
  root.traverse(function(o){
    if(!found && o.isDirectionalLight && o.visible) found = o;
  });
  return found;
};

//Updates per second for the shadows of wind-swayed casters (the a-land-terrain `wind-shadow-rate`
//attribute). 0 = still shadows. Safe before the sun CSM exists and live after it.
ALand.runtime.director.TerrainDirector.prototype.setWindShadowRate = function(hz){
  hz = +hz;
  if(!isFinite(hz) || hz < 0) hz = 0;
  this._windRefreshMs = hz > 0 ? 1000 / hz : 0;
  if(this.sunCSM) this.sunCSM.cfg.windRefreshMs = this._windRefreshMs;
};

ALand.runtime.director.TerrainDirector.prototype._tickSunShadows = function(){
  var renderer = this.sceneEl && this.sceneEl.renderer;
  var CSM = ALand.runtime.terrain && ALand.runtime.terrain.TerrainSunCSM;
  if(!renderer || !CSM || !ALand.core.csm) return;

  if(!this.sunCSM){
    var self = this;
    //Encoding, not the authoring range: this is the world's real relief in metres.
    var vr = ALand.core.heightEncoding(this.mapJson);
    this.sunCSM = new CSM({
      scene: this.sceneEl.object3D,
      //The editor's toggle can be flipped before the first tick ever runs, i.e. before this
      //object exists — so the preference lives on the director and is read at birth.
      enabled: this._sunCsmEnabled !== false,
      //Wind-bent casters' shadow refresh. The preference lives on the director (like `enabled`)
      //so it can be set before this object exists; undefined keeps the CSM's own default.
      windRefreshMs: this._windRefreshMs,
      //THE GROUND-FILL BASELINE, DURABLY. `ALand.debug.csmTune({groundFill: 0})` is live but
      //dies with the page; this is the same switch for a world that wants it off for good.
      //⚠ IT IS NOT FREE TO TURN OFF — it is the entire penumbra. With the far-plane baseline a
      //footprint 50% blocked reads 1.000 (fully lit) instead of 0.500; see the measured table
      //in the reliefProvider below. Turn it off to rule it out, not to leave it off.
      groundFill: this._sunCsmGroundFill !== false,
      //THE GROUND BASELINE'S HEIGHT SOURCE. ⚠ NaN ON A MISS, not the default 0: the mesh built
      //from this drops any quad it could not sample, and a finite sea-level answer for an
      //unstreamed tile would instead build a baseline thirty metres under the world.
      heightAt: function(x, z){ return self.getHeightAt(x, z, NaN); },
      //Fallback relief (used only if the provider below ever returns nothing): the whole
      //world's range, so a cascade always over-covers rather than clips.
      relief: Math.abs(vr[1] - vr[0]),
      //LOCAL relief per cascade (③e): the slab only has to reach the terrain THIS cascade
      //covers, not the whole world's. A near cascade sees 48 m of gentle ground and gets a
      //shallow, high-precision slab (the fix for blocky noon contact shadows); the far one
      //sees the whole hillside and still gets the deep slab that reaches a ridge-top tree.
      //Returns the one-sided max deviation from the ground under the sample point — which is
      //exactly the half-range fit() wants (the old code passed the FULL range, 2x too deep).
      //
      //...and, from the same grid, the FLOOR: the lowest ground in the footprint. That is what
      //the prefill quad paints as its "nothing is here" baseline instead of the far plane, and
      //it is the whole penumbra (core/csm.groundFillZ has the derivation and the numbers). It
      //costs nothing here because the loop below already finds `lo`.
      //
      //⚠ THE PLANE MUST STAY BELOW EVERY RECEIVER IN THE FOOTPRINT, or a receiver under it
      //reads shadowed out of nothing. A 5x5 / 9x9 grid can step over a ditch, hence the margin
      //below — and the same under-sampling the SLAB already lives with (a receiver missed that
      //way falls out of the depth slab, alandCsmIn rejects sc.z > 1, and it drops to the next
      //cascade). Known and bounded, not free: if a hollow ever shows a shadow that is not there,
      //this grid, or `sunFillMargin`, is what to widen.
      //
      //⚠⚠ AND THE MARGIN IS THE WHOLE TUNING KNOB, because it competes DIRECTLY with the caster
      //height: a plane `m` metres below the ground sits (m / sin(altitude)) metres behind the
      //receiver along the sun, and the caster's own gap is (height / sin(altitude)). Same
      //denominator, so the ratio m/height is all that matters and the response is the same at
      //every sun angle. Measured (cascade 0, a 1.25 m figure, footprint 25/50/75/90% blocked;
      //the ideal is 0.750 / 0.500 / 0.250 / 0.100):
      //
      //  far plane (before)   1.000  1.000  0.977  0.589     <- the cliff, nine rounds of it
      //  margin 1.00 m        1.000  0.920  0.455  0.053
      //  margin 0.50 m        0.999  0.731  0.272  0.000
      //  margin 0.25 m        0.923  0.572  0.168  0.000     <- default
      //  margin 0.10 m        0.802  0.457  0.105  0.000
      //
      //A 30 cm pot needs a proportionally smaller margin for the same curve, so this is scaled
      //by the footprint's own roughness rather than being one flat number: 25 cm on ground that
      //is flat, opening up where the grid has more to miss.
      reliefProvider: function(cx, cz, extent){
        //⚠ NaN, NOT THE DEFAULT 0. An unloaded sample answered 0 here, which on a world whose
        //ground sits at y=30 is thirty metres of imaginary pit — and this function AGGREGATES,
        //so one of those bends the plane it fits. See getHeightAt's `miss` argument.
        var pivot = self.getHeightAt(cx, cz, NaN);
        if(!isFinite(pivot)) return Math.abs(vr[1] - vr[0]);
        //11x11, not 5x5: the near cascade's 16 m footprint goes to 2 m spacing, which is what
        //the plane fit below is worth trusting at on terrain authored at about a texel per
        //metre. 363 bilinear lookups a frame across the three cascades.
        //
        //⚠⚠ AND THE LATTICE IS SNAPPED TO THE WORLD, not carried along under the camera. A grid
        //that slides continuously makes every aggregate over it a STEP FUNCTION OF WALKING: the
        //moment a sample crosses into the window the fit moves by a whole sample step, which is
        //tens of centimetres on a slope, which is a visible jump in the penumbra EVERY FRAME.
        //Snapped, the sample SET is constant while the camera crosses a cell and changes by one
        //ring when it leaves — and what is left of that is settled in TerrainSunCSM. The window
        //is one ring wider than the footprint so the snap can never uncover the cascade's edge.
        var n = 11, i, j, lo = pivot, hi = pivot, step = 0;
        var spacing = extent / 8;
        var ox = Math.round(cx / spacing) * spacing, oz = Math.round(cz / spacing) * spacing;
        var grid = new Array(n * n);
        for(i = 0; i < n; i++){
          for(j = 0; j < n; j++){
            var h = self.getHeightAt(ox + (i - (n - 1) / 2) * spacing,
                                      oz + (j - (n - 1) / 2) * spacing, NaN);
            grid[i * n + j] = h;
            if(!isFinite(h)) continue;
            if(h < lo) lo = h; else if(h > hi) hi = h;
          }
        }
        //THE BASELINE PLANE: a LEAST-SQUARES FIT of the ground, not its minimum (round 10c).
        //
        //⚠⚠ HOWEVER FAR THE PLANE SITS UNDER THE GROUND IS SHADOW THAT NEVER GETS DRAWN. It is
        //a virtual ground, so a caster's shadow edge only appears about 5*(drop + spread)*
        //cot(altitude) metres down its own length — and cot blows up at exactly the sun angle
        //anyone judges a shadow at. A plane through the footprint's MINIMUM carries the whole
        //downward relief as that drop; at a 14 degree sun and 0.75 m of drop, a 1.25 m boy lost
        //the first three metres of his 4.9 m shadow and read as peter-panning no matter what the
        //blur did. The fit itself lives in core/csm.fitPlane, with the rest of the math.
        var fit = ALand.core.csm.fitPlane(grid, n, spacing);
        //⚠ A FIT NEEDS MOST OF ITS GRID. The outer ring of a 1024 m cascade routinely reaches
        //past what is resident, and a plane fitted to the resident fragment points somewhere the
        //terrain does not go. Below three fifths, decline: the caller falls back to the
        //far-plane baseline, which is the old behaviour, not a wrong shadow.
        if(!fit || fit.finite < n * n * 0.6){
          return Math.min(Math.abs(vr[1] - vr[0]), Math.max(hi - pivot, pivot - lo) + 1.0);
        }
        //⚠ SMALL ON PURPOSE. The margin is a floor under the fit's own residual, not a safety
        //cushion — every centimetre of it is centimetres of missing shadow times cot(altitude).
        //The grid is snapped and 2 m apart on the near cascade over terrain authored at about a
        //texel per metre, so the fit is close and the residual carries the real uncertainty.
        //⚠⚠ THE FLOOR IS THE WHOLE PENUMBRA AT A LOW SUN, and 0.05 was already too much.
        //Measured (a 1.25 m caster at 14.2 deg, footprint 25/50/75/90% blocked; ideal
        //0.750 / 0.500 / 0.250 / 0.100), varying drop+spread:
        //   0.01 m   0.900  0.548  0.155  0.000    <- near ideal
        //   0.05 m   1.000  0.967  0.572  0.129    <- what shipped
        //   0.20 m   1.000  1.000  0.999  0.811    <- gone
        //Everything here is multiplied by cot(altitude), so the same floor that is invisible at
        //noon eats most of the soft edge at dusk. It is a FLOOR under the fit's own residual,
        //not a safety cushion: on rough ground `fit.below` and the step term below dominate it
        //anyway, and it only binds where the ground really is flat — which is exactly where
        //nothing needs protecting. ⚠ Raising it "to be safe" is spending penumbra to buy
        //nothing. Live: ALand.debug.csmTune({fillMargin: n}).
        var floor = self.sunFillMargin == null ? 0.02 : self.sunFillMargin;
        var margin = Math.max(floor, fit.below);
        //What the grid could still have stepped over BETWEEN samples: the residual it did see,
        //plus a quarter of the biggest adjacent step as insurance on rough ground. This is what
        //keeps an unsampled ditch a soft darkening instead of a black patch.
        //⚠ THE SAME FLOOR, not a second hardcoded one. The measurement above varied drop and
        //spread TOGETHER because the receiver only ever sees their sum; leaving a 0.05 here
        //while the margin came down would have held the response exactly where it was and made
        //`fillMargin` look like it does nothing.
        var spread = Math.max(floor, fit.below, fit.above * 0.5, step * 0.25);
        return {relief: Math.min(Math.abs(vr[1] - vr[0]),
                                 Math.max(hi - pivot, pivot - lo) + 1.0),
                //⚠⚠ HOW FAR THIS FIT ACTUALLY SAW, in metres from the centre. The caller paints
                //the plane across the cascade's GROUND footprint, which at a low sun is far
                //bigger than this grid: `extent` is measured perpendicular to the light, so the
                //ground under it stretches by 1/sin(altitude) — 4x at 14 degrees. Measured on
                //cascade 0: fitted over 20 m, PAINTED ACROSS 64 m, i.e. extrapolated 3.2x
                //beyond its own samples, and a 0.088 tilt over that much extrapolation is 1.95 m
                //of height error. That is what put the baseline ABOVE the ground and shadowed
                //the whole footprint. The caller knows the sun and this does not, so report the
                //support and let it price the extrapolation.
                supportM: (n - 1) / 2 * spacing,
                //y = y0 + dydx*x + dydz*z, in WORLD coordinates (the grid was centred on
                //ox/oz, so the intercept has to be shifted back off the centre).
                plane: {y0: fit.y0 - margin - fit.dydx * ox - fit.dydz * oz,
                        dydx: fit.dydx, dydz: fit.dydz},
                spread: spread};
      },

      //THE TERRAIN'S OWN CASTERS. The live patch list, so the cascade pass can swap each drawn
      //patch to its EVSM twin and rasterize the ground exactly as terrain.vert draws it — see
      //core/csm.DEFAULTS.terrainCaster. Handing over the array itself (not a copy) is
      //deliberate: it is read once per cascade render and the director mutates it constantly.
      patchProvider: function(){ return self.patches; },
      //What moves by itself (animated, floating, wind-blown) and so shadows from a tile of its
      //own instead of the cascades — see TerrainSunCSM._renderMovers.
      moverProvider: function(camPos, cfg, windTiled){
        var oi = self._objectInstancer;
        return (oi && oi.collectMovers) ? oi.collectMovers(camPos, cfg, windTiled) : null;
      },
      casterProvider: function(){
        var out = [], i, inst = self._objectInstancer;
        if(inst && inst._byAsset){
          for(var id in inst._byAsset){
            if(!inst._byAsset.hasOwnProperty(id)) continue;
            //Every LOD level is a caster: an instance drawn as its impostor must cast its
            //impostor's shadow, not the full mesh's. A level currently drawing nothing has
            //count 0, so it costs a bound-and-skipped draw and no rasterization.
            var levels = inst._byAsset[id].levels || [];
            for(var L = 0; L < levels.length; L++){
              var meshes = levels[L].meshes || [];
              for(i = 0; i < meshes.length; i++) out.push(meshes[i]);
            }
          }
        }
        //THE INSTANCER IS NOT THE ONLY THING THAT PUTS GEOMETRY IN THE WORLD. Routes lay bent
        //kit pieces — a bridge deck, a railing, a fence run — and those were casting nothing.
        //RouteMeshBuilder decides which of its own meshes cast (see its `casters`).
        var RMB = ALand.runtime.RouteMeshBuilder;
        if(RMB && RMB.casters){
          var routeCasters = RMB.casters(self);
          for(i = 0; i < routeCasters.length; i++) out.push(routeCasters[i]);
        }
        //...and neither is a-land. Anything a SIBLING put in the scene — an avatar, a vehicle,
        //a dropped item — registers through addShadowCaster and lands here. See that method.
        var ext = self._externalCasters;
        if(ext){ for(i = 0; i < ext.length; i++) out.push(ext[i]); }
        return out;
      }
    });
  }

  //Re-find the sun periodically rather than every frame: the traversal is cheap but not
  //free, and a light entity can appear at any time (A-Frame builds them asynchronously).
  this._sunScan = (this._sunScan || 0) + 1;
  if(!this._sunLight || !this._sunLight.parent || (this._sunScan % 30) === 0) this._sunLight = this._findSun();

  var dir = null;
  if(this._sunLight && this._sunLight.visible){
    //A three DirectionalLight shines from its position TOWARD its target; the shader's
    //`direction` is the reverse (toward the light), and so is ours.
    this._sunL = this._sunL || new THREE.Vector3();
    this._sunT = this._sunT || new THREE.Vector3();
    this._sunLight.getWorldPosition(this._sunL);
    this._sunLight.target.getWorldPosition(this._sunT);
    dir = this._sunL.sub(this._sunT).normalize();
  }

  var camX = this._tmpCamPos.x, camZ = this._tmpCamPos.z;
  var groundY = this.getHeightAt(camX, camZ);
  if(!isFinite(groundY)) groundY = this._tmpCamPos.y;

  //Only when a cascade actually re-rendered (or the map switched on/off) does anything the
  //receivers read change — so both pushes are rare, not per-frame.
  if(this.sunCSM.render(renderer, this.camera, dir, groundY)){
    this._applyLightingUniformsAll();                       //terrain: one uniform block per patch
    if(ALand.runtime.ObjectMaterial){                       //objects: one shared bus, one write
      ALand.runtime.ObjectMaterial.setSunShadow(this.sunCSM.uniforms());
    }
  }
};

//── shadow casters a-land did not place ─────────────────────────────────────────────────
//
//Every caster a-land knows about is one it placed itself, and none of them move: the sun
//CSM is built around that (see TerrainSunCSM's header — cascades re-render only when the
//sun turns, the camera crosses a texel, or the object set changes). A sibling component
//with something in the scene — an avatar, a vehicle, a dropped item — had no way in at
//all, so it simply cast nothing.
//
//`mesh` is any three Mesh, SkinnedMesh included (the caster shader deforms skinned casters
//rather than casting their bind pose). Stamp `mesh.userData._alandCasterHeight` with the
//caster's world height to skip the Box3 measurement, which on a SkinnedMesh is both slow
//and wrong. A moving caster must then keep asking for a re-render: see
//invalidateSunShadowMaps, which is the CHEAP one.
ALand.runtime.director.TerrainDirector.prototype.addShadowCaster = function(mesh){
  if(!mesh) return false;
  var list = this._externalCasters || (this._externalCasters = []);
  if(list.indexOf(mesh) !== -1) return false;
  list.push(mesh);
  this.invalidateSunShadows();          //the caster SET changed: rebuild, then re-render
  return true;
};

//THE HERO: one character whose self-shadow gets its own cascade. He must ALSO be registered
//with addShadowCaster — the hero map is his self-shadow only, and his shadow on the ground
//still comes from the ordinary cascades. His material then has to opt in on the receiving
//side too, with ObjectMaterial.applyPhotometry(shader, {sunShadow: true, hero: true}); the map
//without the define shadows nothing, and the define without the map is inert.
//
//See core/csm.DEFAULTS.hero for what this buys and why: the artifact it removes is sub-texel
//phase noise (cascade 0 snaps its grid to the WORLD, so a walking character re-quantizes every
//frame and his cloth fizzes like static), and the cure is a box centred on HIM.
ALand.runtime.director.TerrainDirector.prototype.setHeroShadowCaster = function(mesh, heightM){
  if(!this.sunCSM) return false;
  var ok = mesh ? this.sunCSM.setHero(mesh, heightM) : this.sunCSM.clearHero();
  //The hero map is published through the same uniforms() the cascades use, so the receivers
  //need one write to pick it up — they are otherwise only written when a cascade re-renders.
  if(ALand.runtime.ObjectMaterial && ALand.runtime.ObjectMaterial.setSunShadow){
    ALand.runtime.ObjectMaterial.setSunShadow(this.sunCSM.uniforms());
  }
  return ok;
};

ALand.runtime.director.TerrainDirector.prototype.removeShadowCaster = function(mesh){
  var list = this._externalCasters;
  if(!list) return false;
  var i = list.indexOf(mesh);
  if(i === -1) return false;
  list.splice(i, 1);
  this.invalidateSunShadows();
  return true;
};

//What the sun shadow map is doing, for diagnosing a bad-looking shadow. See SunCSM.stats.
ALand.runtime.director.TerrainDirector.prototype.sunShadowStats = function(){
  return this.sunCSM ? this.sunCSM.stats() : null;
};

//The caster set is unchanged but a caster MOVED (or deformed). Re-render the cascades and
//nothing else — this skips the caster rebuild, which disposes and re-creates a material per
//caster and is far too heavy to run every frame behind a walking character.
//
//`through` limits the work to cascades 0..through; omit it for "all of them". A caster that
//stays near the camera only ever needs cascade 0, and asking for just that is what makes a
//per-frame invalidation cheap enough to run. Note this must be called EVERY frame a caster
//HOW FAR PLACED OBJECTS DRAW, in metres, for the whole world. `endM` alone gives a fade band over
//the last tenth; pass both to place the band yourself; pass nothing to restore the default (the
//farthest sun cascade, with no fade — what a world got before this was settable).
//
//This is the public knob: it exists so a page can trade view distance for frame rate on hardware
//the author never had. It is deliberately not per-asset — per-asset detail is already the LOD
//screen thresholds, and a second per-asset distance would be two ways to say the same thing.
//
//Safe before the objects have loaded: the instancer applies it when it is created.
ALand.runtime.director.TerrainDirector.prototype.setObjectDrawDistance = function(startM, endM){
  this._objectDrawDistance = (startM == null && endM == null) ? null : {start: startM, end: endM};
  if(this._objectInstancer) return this._objectInstancer.setDrawDistance(startM, endM);
  return null;
};

//The resolved pair plus whether it was authored or derived, or null if there are no objects yet.
ALand.runtime.director.TerrainDirector.prototype.objectDrawDistance = function(){
  return this._objectInstancer ? this._objectInstancer.drawDistance() : null;
};

//moves: rate-limiting it does not smooth the shadow, it makes it visibly lag and step.
//
//⚠ THIS WAS DEFINED TWICE, and the second one — identical but taking NO ARGUMENT — silently
//replaced this one on the prototype. So `through` was always undefined and every caller got
//"all cascades", including a walking avatar asking for the near one. The cost is the obvious
//half; the visible half is worse. core/csm.schedule renders only ONE stale cascade per tick
//when the sun itself has not moved, so with all three permanently stale they re-render in
//round-robin and each holds a DIFFERENT instant of the animation. The ground straddles their
//boundaries, so its shadows step between cascade bands every frame — a flicker that is
//strongest on the terrain and barely visible on the character casting it.
//
//JavaScript will not warn about a duplicate prototype assignment. sun-csm.test.js now asserts
//that every method on this prototype is defined exactly once.
ALand.runtime.director.TerrainDirector.prototype.invalidateSunShadowMaps = function(through){
  if(this.sunCSM) this.sunCSM.invalidateShadows(through);
  this._lightShadowsDirty = true;   //same reasoning as invalidateSunShadows below
};

//The object world changed: every cascade's caster set is stale. Called by ObjectInstancer
//after a rebuild — placing one tree re-renders three cascades over the next three frames.
//The DRAWN TERRAIN changed: a tile streamed in, or a patch took a new node or lod. Only the
//cascades that rasterize terrain are stale, and only in content — see SunCSM.invalidateTerrain
//for why this must not borrow the sun's "all cascades this frame" escalation.
ALand.runtime.director.TerrainDirector.prototype.invalidateTerrainShadows = function(only){
  if(this.sunCSM && this.sunCSM.invalidateTerrain) this.sunCSM.invalidateTerrain(only);
};

//THE CULLED SET CHANGED: the instancer re-binned for a camera move and some counts differ. Same
//objects, so no caster rebuild — round-robin content staleness, see SunCSM.invalidateObjects.
//Three's own shadow map is still flagged: it draws the same instanced meshes, whose counts moved.
//`sunOnly`: the SUN's cascades only, leaving three's light shadow maps alone. For anything that
//refreshes on a timer: every point light re-renders all
//six faces of the WHOLE object scene when those maps are flagged, so one waving flag in a world
//of 20 shadowed lanterns cost ~1400 scene draws a second and hung Firefox outright (2026-12-01).
ALand.runtime.director.TerrainDirector.prototype.invalidateSunShadowObjects = function(sunOnly){
  if(this.sunCSM && this.sunCSM.invalidateObjects) this.sunCSM.invalidateObjects();
  else if(this.sunCSM) this.sunCSM.invalidateShadows();
  if(!sunOnly) this._lightShadowsDirty = true;
};

ALand.runtime.director.TerrainDirector.prototype.invalidateSunShadows = function(){
  if(this.sunCSM) this.sunCSM.invalidateCasters();
  //Every reason the cascades are stale — a caster appeared, moved, or went away — is the same
  //reason three's own shadow map is stale. Folding it in here rather than at the five call sites
  //means a future invalidation can never remember one and forget the other.
  this._lightShadowsDirty = true;
};

//THE SAME SIGNAL, for three's own shadow map — the one placed point/spot lights render into.
//The editor runs it with autoUpdate OFF (see bridge.js _enableShadowMaps): with it on, every
//placed object is re-rasterized into every shadow-map face every frame forever, which on a
//scattered hillside is the entire frame budget spent re-deriving a picture that did not change.
//
//Consumed ONCE, in tick, because three clears needsUpdate itself after the pass it triggers —
//so this only has to survive from the edit that caused it to the next frame.
ALand.runtime.director.TerrainDirector.prototype.invalidateLightShadows = function(){
  this._lightShadowsDirty = true;
};

ALand.runtime.director.TerrainDirector.prototype._applyCsmUniforms = function(material){
  var u = material && material.uniforms;
  if(!u || !u.u_csmOn) return;                 //pre-regen shader: no cascade uniforms yet
  if(!this.sunCSM){ u.u_csmOn.value = 0; return; }
  var s = this.sunCSM.uniforms();
  //Before the early return: a world can have a moving object and no cascade caster at all. All
  //of it BY REFERENCE — the CSM edits these in place every frame, so no patch is touched again.
  if(s.movers && u.u_moverInfo){
    u.u_moverInfo.value = s.movers.info;
    u.u_moverRight.value = s.movers.right;
    u.u_moverUp.value = s.movers.up;
    u.u_moverFwd.value = s.movers.fwd;
    u.u_moverBox.value = s.movers.box;
    u.u_moverAux.value = s.movers.aux;
    u.u_csmParams.value.set(s.params[0], s.params[1], s.params[2], s.params[3]);
  }
  u.u_csmOn.value = s.on;
  if(!s.on) return;
  u.u_csmArray.value = s.map;
  u.u_csmMat0.value.copy(s.matrices[0]);
  u.u_csmMat1.value.copy(s.matrices[1]);
  u.u_csmMat2.value.copy(s.matrices[2]);
  u.u_csmSize.value.set(s.sizes[0], s.sizes[1], s.sizes[2]);
  u.u_csmParams.value.set(s.params[0], s.params[1], s.params[2], s.params[3]);
  u.u_csmBlur.value = s.blurTexels;
  if(s.slabs && u.u_csmSlab) u.u_csmSlab.value.set(s.slabs[0], s.slabs[1], s.slabs[2]);
  if(s.texels && u.u_csmTexel) u.u_csmTexel.value.set(s.texels[0], s.texels[1], s.texels[2]);
  if(s.soften && u.u_csmSoften) u.u_csmSoften.value.set(s.soften[0], s.soften[1]);
};

ALand.runtime.director.TerrainDirector.prototype._applyHorizonUniforms = function(material){
  var u = material && material.uniforms;
  if(!u || !u.u_horizonOn) return;             //pre-regen shader: no horizon uniforms yet
  var a = this._horizonAtlas;
  var live = !!(this._horizonTex && a && this._horizonPreview !== false);
  u.u_horizonTex.value = this._horizonTex || null;
  u.u_horizonOn.value = live ? 1 : 0;
  u.u_horizonSoft.value = (this._horizonSoft != null) ? this._horizonSoft : 0.03;
  if(!a) return;
  u.u_horizonAtlas.value.set(a.cols, a.rows, a.w, a.h);
  u.u_horizonK.value = a.K;
  u.u_horizonOrigin.value.set(0, 0);           //the bake frame IS the world frame
  u.u_horizonExtent.value.set(a.worldX || 1, a.worldZ || 1);
};

//The terrain reads the pair as TWO LAYERS OF ONE ARRAY (terrain.frag's u_lightArray), which
//is one texture unit instead of two out of a budget of sixteen. They qualify because they are
//identical in every way an array cares about -- same size, RGBA8, Linear/Linear, clamped, no
//mips -- and because _setLightSurfaceTextures is the only place either is ever built.
//
//⚠ THE TWO DataTextures STAY. They are the blit sources, and ObjectMaterial reads the
//occlusion half DIRECTLY for the sun's ground bounce (setGroundLight below). (This said objects
//compile as GLSL ES 1.00; they have not since ObjectMaterial.adopt() moved them to GLSL3 — its
//probe volume is already a sampler2DArray — so handing objects layer 0 and retiring the
//standalone _lightTex is now possible, just not done.)
ALand.runtime.director.TerrainDirector.prototype._buildLightArray = function(w, h){
  var renderer = this.sceneEl && this.sceneEl.renderer;
  var TTA = ALand.runtime.streaming && ALand.runtime.streaming.TileTextureArray;
  if(!renderer || !TTA) return;
  //reserved 2 / capacity 0: both layers are fixed, nothing is ever allocated out of it.
  this._lightArray = new TTA({
    renderer: renderer, name: 'lightmap', width: w, height: h,
    capacity: 0, reserved: 2,
    format: THREE.RGBAFormat, type: THREE.UnsignedByteType,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
  });
  this._lightArray.blit(0, this._lightTex);
  this._lightArray.blit(1, this._lightGITex);
};

//`h` defaults to `w` — the in-memory bake's surface field is always square, but a stitched
//disk atlas need not be (a non-square world tiles to a non-square grid).
ALand.runtime.director.TerrainDirector.prototype._makeLightTexture = function(data, w, h){
  var t = new THREE.DataTexture(data, w, h || w, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearFilter;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
};

//Show/hide the baked contribution without discarding it (the panel's Preview checkbox).
ALand.runtime.director.TerrainDirector.prototype.setLightingBakePreview = function(on){
  this._lightingPreview = !!on;
  this._applyLightingUniformsAll();
  this._pushObjectSky();
  this._pushSkyVolume();
};

//--- the altitude term ------------------------------------------------------------------
//The ceiling the morph distance measures the camera's height ABOVE (_collectNeededNodes'
//`dy`, and the identical expression in terrain.vert). Ground, not envelope: a camera at
//500 m does not need half-metre tessellation directly under it, and reading the storage
//envelope's top instead — [-200, 4000] over 70 m hills — meant `dy` was always 0 and that
//whole behaviour never fired once.
//
//SELF-SYNCHRONIZING WITH THE SHADER, deliberately. This value must match terrain.vert
//exactly or patches land in different bands on the two sides and morph seams open. But
//shaders.js is GENERATED, regenerated by hand, and can legitimately lag the GLSL source —
//so rather than shipping a half-landed state, we ask the compiled shader whether it knows
//u_reliefTop and use the old envelope top when it does not. A pre-regen build behaves
//EXACTLY as it always did; the improvement switches on when the generator runs.
ALand.runtime.director.TerrainDirector.prototype._reliefTop = function(){
  var enc = ALand.core.heightEncoding(this.mapJson);
  if(this._shaderKnowsRelief === undefined){
    var v = ALand.runtime.shaders && ALand.runtime.shaders.terrainVert;
    this._shaderKnowsRelief = !!v && (Array.isArray(v) ? v.join('\n') : String(v)).indexOf('u_reliefTop') >= 0;
    if(!this._shaderKnowsRelief){
      console.info('[a-land] shaders.js predates u_reliefTop; the LOD altitude term stays ' +
                   'on the height encoding (run create-shader.py to pick it up)');
    }
  }
  if(!this._shaderKnowsRelief) return enc[1];
  //reliefRange falls back to the encoding on a world that was never light-baked, which is
  //the same number the line above returns — so an unbaked world is unaffected either way.
  return ALand.core.reliefRange(this.mapJson)[1];
};

//--- distance fades ---------------------------------------------------------------------
//How far material detail, tiled albedo and parallax survive before they are faded out.
//
//These were three hard-coded pairs in TerrainMaterial, commented "Tuned for the test world;
//raise both with bigger material textures or larger worlds" — and nothing ever raised them.
//On a 4096 m world with 4 m tiling, everything past 700 m became one flat average colour per
//material, which reads as the splat map being "super local" when in fact the splat sampling
//is identical at every range.
//
//THE ANCHOR IS WHEN THE REPEAT STOPS BEING VISIBLE, not a taste value. At a 1080p/80° view
//there are about 643/d screen pixels per world metre, so a `tiling`-metre pattern period
//subtends 1.5 px — the point it stops reading as a pattern and starts reading as noise — at
//d ≈ 428·tiling. Fade out over the approach to that: 130·tiling to 430·tiling.
//
//Detail normals alias sooner than albedo repeats do, so they keep their own (much nearer)
//ratio; POM is a COST fade, ~6 height taps a fragment, and is deliberately not scaled at all.
//
//⚠ THE RATIOS ONLY EVER RAISE THE OLD CONSTANTS, NEVER LOWER THEM. They were derived to
//reproduce the shipped values (80/300, 150/700) at the DEFAULT tiling of 8 — which means a
//world with finer tiling got them HALVED. greenfield tiles at 4, so detail fade went 80→300
//down to 40→152 and every mid-range slope lost its surface relief and read smooth and empty.
//Aliasing sooner at finer tiling is defensible in theory; shipping less detail than the build
//before it is not. The floors are those original constants.
ALand.runtime.director.TerrainDirector.prototype._defaultFades = function(){
  //The MEDIAN material tiling, not the mean: one 64 m cliff material among eight 2 m ground
  //ones should not drag the whole world's fades out with it.
  var tiling = ALand.runtime.MaterialLibrary ?
    ALand.runtime.MaterialLibrary._TILING_DEFAULT : 8;
  var lib = this.materialLibrary;
  if(lib && lib.tiling && lib.tiling.length){
    var t = [];
    for(var i = 0; i < lib.tiling.length; i++) if(lib.tiling[i] > 0) t.push(lib.tiling[i]);
    if(t.length){ t.sort(function(a, b){ return a - b; }); tiling = t[t.length >> 1]; }
  }
  //Nothing gains from fading past the far corner — beyond it there is no terrain to fade.
  var size = (this.mapJson && this.mapJson.bounds && this.mapJson.bounds.size) || [1024, 1024];
  var diag = Math.sqrt(size[0] * size[0] + size[1] * size[1]);
  //The corner clamp may only pull the END in as far as the start. A small map otherwise
  //inverts the pair: a 256 m world with 8 m tiling derived repeat [1040, 362], and GLSL's
  //smoothstep with edge0 > edge1 returns 1 for every nearer fragment, so the whole terrain
  //drew its materials' AVERAGE colour, at your feet (checkerboard-islands, 2026-12-16).
  //Start past the corner just means nothing on this map is far enough to fade.
  function span(start, end){ return [start, Math.max(Math.min(end, diag), start + 1)]; }
  return {
    detail: span(Math.max(10 * tiling, 80), Math.max(38 * tiling, 300)),
    repeat: span(Math.max(130 * tiling, 150), Math.max(430 * tiling, 700)),
    pom:    [30, 100]
  };
};

//Resolve authored-or-derived once, then push. Called when the map lands and again whenever
//the material set changes, because the derived values read material tiling.
ALand.runtime.director.TerrainDirector.prototype._refreshFades = function(){
  var d = this._defaultFades(), o = this._fadeOpts;
  this._fades = {
    detail: o.detail || d.detail,
    repeat: o.repeat || d.repeat,
    pom:    o.pom    || d.pom
  };
  this._applyLightingUniformsAll();
};

//UniformsUtils.merge DEEP-COPIES, so every patch owns a private copy of these — there is no
//shared uniform object to write once. Hence: through the choke point, like everything else.
ALand.runtime.director.TerrainDirector.prototype._applyFadeUniforms = function(material){
  var u = material && material.uniforms, f = this._fades;
  if(!u || !f || !u.u_repeatFadeStart) return;   //pre-regen shader: no fade uniforms yet
  u.u_detailFadeStart.value = f.detail[0]; u.u_detailFadeEnd.value = f.detail[1];
  u.u_repeatFadeStart.value = f.repeat[0]; u.u_repeatFadeEnd.value = f.repeat[1];
  u.u_pomFadeStart.value    = f.pom[0];    u.u_pomFadeEnd.value    = f.pom[1];
};

//The single choke point for every baked-lighting uniform — new patches AND pooled
//ones come through here (see _acquirePatch), so the sun shadow rides along for free.
ALand.runtime.director.TerrainDirector.prototype._applyLightingUniforms = function(material){
  var u = material && material.uniforms;
  this._applyHorizonUniforms(material);        //independent of the LightBake below
  this._applyCsmUniforms(material);            //...and so are the object sun cascades
  this._applyFadeUniforms(material);           //...and so are the distance fades
  if(!u || !u.u_lightBake) return;             //pre-regen shader: no bake uniforms yet
  var live = !!(this._lightArray && this._lightingPreview !== false);
  u.u_lightArray.value = this._lightArray ? this._lightArray.texture : null;
  u.u_lightRange.value = this._lightRange || 64;
  if(this._lightExtent) u.u_lightExtent.value.set(this._lightExtent[0], this._lightExtent[1]);
  //Usually the bake frame IS the world frame. The disk path is the exception: exported
  //tiles are EDGE-aligned (texel 0 sits on the tile's min edge) while a DataTexture samples
  //CELL-centred, so setLightingFromDisk offsets the frame by half a texel to make the two
  //conventions coincide exactly. Anything that sets _lightOrigin means it.
  var o = this._lightOrigin;
  u.u_lightOrigin.value.set(o ? o[0] : 0, o ? o[1] : 0);
  u.u_lightBake.value = live ? 1 : 0;
};

ALand.runtime.director.TerrainDirector.prototype._applyLightingUniformsAll = function(){
  var i;
  for(i = 0; i < this.patches.length; i++) this._applyLightingUniforms(this.patches[i].material);
  //Pooled patches too, or a recycled one snaps back unlit the moment it is reused.
  for(i = 0; i < this.patchPool.length; i++) this._applyLightingUniforms(this.patchPool[i].material);

  //Objects read the SAME lightmap, for the sun's ground bounce (ObjectMaterial's
  //alandGroundBounce). Pushed from HERE rather than from setLightingBake, because this is
  //the one function every path that touches the light textures ends in — the live bake,
  //the disk stitch, and the preview toggle alike. Hooking the two upload sites instead
  //would have left objects still bouncing light with the preview switched off, which is
  //the exact half-on state setProbePreview exists to prevent.
  var OM = ALand.runtime.ObjectMaterial;
  if(OM && OM.setGroundLight){
    var live = !!(this._lightTex && this._lightingPreview !== false);
    var o = this._lightOrigin;
    OM.setGroundLight(live ? {
      tex: this._lightTex,
      origin: [o ? o[0] : 0, o ? o[1] : 0],
      extent: this._lightExtent || [1, 1]
    } : null);
  }
};

ALand.runtime.director.TerrainDirector.prototype._releasePatch = function(patch){
  patch.setVisible(false);
  var i = this.patches.indexOf(patch);
  if(i !== -1) this.patches.splice(i, 1);
  this.patchPool.push(patch);
};

//Recursive CDLOD node selection. Visits a quadtree node; either marks it
//"needed" at its current LOD, or subdivides into its 4 children and recurses
//(down to minLod, which may be negative = sub-tile nodes). Skips nodes whose
//footprint lies entirely outside the world bounds. Node keys are strings
//('lod:x:y') because tileId's bit packing can't hold negative lods.
//
//Distance includes the camera's altitude ABOVE the terrain's maximum height
//(vTop): a camera flying 500m up doesn't need 0.5m tessellation directly
//below it — without the dy term the high-altitude view tessellated the
//ground underfoot as if standing on it.
ALand.runtime.director.TerrainDirector.prototype._collectNeededNodes = function(
  neededNodes, lod, tx, ty, camX, camY, camZ, tileSize, worldBounds, bands, vTop
){
  var tileMath = ALand.core.tileMath;
  var b = tileMath.tileBounds(tx, ty, lod, tileSize);
  if(b.maxX <= 0 || b.maxZ <= 0 || b.minX >= worldBounds[0] || b.minZ >= worldBounds[1]) return;
  var dXZ = tileMath.tileDistance(camX, camZ, tx, ty, lod, tileSize);
  var dy = Math.max(0, camY - vTop);
  var d = Math.sqrt(dXZ * dXZ + dy * dy);
  var desiredLod = this.minLod + tileMath.lodForDistance(d, bands);
  if(lod === this.minLod || desiredLod >= lod){
    neededNodes[lod + ':' + tx + ':' + ty] = {lod: lod, x: tx, y: ty, distance: d};
    return;
  }
  var cx = tx * 2, cy = ty * 2;
  this._collectNeededNodes(neededNodes, lod - 1, cx,     cy,     camX, camY, camZ, tileSize, worldBounds, bands, vTop);
  this._collectNeededNodes(neededNodes, lod - 1, cx + 1, cy,     camX, camY, camZ, tileSize, worldBounds, bands, vTop);
  this._collectNeededNodes(neededNodes, lod - 1, cx,     cy + 1, camX, camY, camZ, tileSize, worldBounds, bands, vTop);
  this._collectNeededNodes(neededNodes, lod - 1, cx + 1, cy + 1, camX, camY, camZ, tileSize, worldBounds, bands, vTop);
};

//The streamed tile backing a render node: the node itself for lod >= 0,
//its LOD-0 ancestor tile for sub-tile nodes.
ALand.runtime.director.TerrainDirector.prototype._tileForNode = function(node){
  var shift = Math.max(0, -node.lod);
  return {
    lod: Math.max(node.lod, 0),
    x: node.x >> shift,
    y: node.y >> shift
  };
};

//Vertex displacement amplitude for a node lod. Enabled out to lod 0 (4m
//vertex spacing): the vertex shader band-limits the height field to the
//grid's spacing (mip selection), so coarse grids carry the properly
//low-passed relief instead of aliasing — and the relief decays GRADUALLY
//across LOD rings via successive mips. Cutting displacement off at the
//finest lods instead (the old spacing <= 1m rule) melted 2m of bumps to
//zero across one morph ring at ~60-80m, a visible shimmer band that swept
//with the camera. Past lod 0 the residual band-limited amplitude is tiny,
//so the final fade to 0 (in lod 0's morph zone, ~300m out) is sub-pixel.
//Returns the LOD gate / global multiplier only — the actual relief depth in
//meters is per-material (paramsTex.b, from displacementScale). The old
//flat 2.0 here applied TWO METERS of relief to every material; harmless when
//the coarse grid's mip band-limiting averaged it away, but the 128-grid /
//minLod -4 density resolves the height field almost fully near the camera,
//which turned dirt and sand into meter-deep grooves.
ALand.runtime.director.TerrainDirector.prototype._displacementForLod = function(lod, tileSize){
  var spacing = tileSize * ALand.core.tileMath.lodScale(lod) / ALand.runtime.PATCH_RESOLUTION;
  return (spacing <= 4.01) ? 1.0 : 0.0;
};

//Enqueue one streamed tile (height + splat) if not already cached. The
//streamer dedupes repeat enqueues and bumps priority on the later ones.
//A compositor PLACEHOLDER half (allocated by TextureCompositor._tileHalves, never folded)
//holds an empty/all-255 stand-in, not real content, so it must not suppress the disk
//fetch — otherwise the id is stuck on the empty index pair for the session and the shader
//draws u_fallbackColor. Mirrors TileStreamer._cached.
ALand.runtime.director.TerrainDirector.prototype._streamCached = function(cache, id){
  return cache.has(id) && !cache.isPlaceholder(id);
};
ALand.runtime.director.TerrainDirector.prototype._enqueueTile = function(lod, x, y, prio){
  var id = ALand.core.tileMath.tileId(lod, x, y);
  if(!this.heightCache.has(id)){
    this.heightStreamer.enqueue(id, this._urlForTile('height', lod, x, y), prio, lod, x, y);
  }
  if(this.splatSource && !this._streamCached(this.splatCache, id)){
    this.splatStreamer.enqueue(id, this._urlForTile('splat', lod, x, y), prio, lod, x, y);
  }
  if(this.splat2Source && !this._streamCached(this.splat2Cache, id)){
    this.splat2Streamer.enqueue(id, this._urlForTile('splat2', lod, x, y), prio, lod, x, y);
  }
  if(this.splatIdxSource && !this._streamCached(this.splatIdxCache, id)){
    this.splatIdxStreamer.enqueue(id, this._urlForTile('splatIdx', lod, x, y), prio, lod, x, y);
  }
  if(this.splatIdx2Source && !this._streamCached(this.splatIdx2Cache, id)){
    this.splatIdx2Streamer.enqueue(id, this._urlForTile('splatIdx2', lod, x, y), prio, lod, x, y);
  }
};

//The streamed tile backing a node's PARENT node — i.e. the node's morph
//target — or null when the morph needs no second tile: sub-tile nodes
//(parent backs onto the same LOD-0 tile), nodes past the last morph band,
//and maxLod nodes (no parent at all). A node is only "ready" to render
//once this tile is cached too: the shader blends heights/normals/splat
//toward it across the morph zone, and binding a self-fallback instead
//(because the parent tile happened not to be cached at creation time) made
//the morph a silent no-op — the patch then POPPED at the LOD swap it was
//supposed to be easing into.
ALand.runtime.director.TerrainDirector.prototype._parentTileForNode = function(node){
  if(node.lod >= this.heightSource.maxLod) return null;
  if(node.lod - this.minLod >= this.lodBands.length) return null;
  var own = this._tileForNode(node);
  var pt = this._tileForNode({lod: node.lod + 1, x: node.x >> 1, y: node.y >> 1});
  if(pt.lod === own.lod && pt.x === own.x && pt.y === own.y) return null;
  return pt;
};

//The GRANDPARENT node's backing tile — morph stage 2's height source (see
//terrain.vert: over-refined children keep collapsing through the parent's
//band). Null when no distinct tile is needed: deep sub-tile nodes (grand
//backs onto the same LOD-0 tile — the patch self-falls-back, which is the
//correct target there), no parent band (stage 2 disabled), or past maxLod.
ALand.runtime.director.TerrainDirector.prototype._grandTileForNode = function(node){
  if(node.lod + 2 > this.heightSource.maxLod) return null;
  if(node.lod + 1 - this.minLod >= this.lodBands.length) return null;
  var own = this._tileForNode(node);
  var gt = this._tileForNode({lod: node.lod + 2, x: node.x >> 2, y: node.y >> 2});
  if(gt.lod === own.lod && gt.x === own.x && gt.y === own.y) return null;
  return gt;
};

ALand.runtime.director.TerrainDirector.prototype.tick = function(time, timeDelta){
  if(!this._ready) return;

  //⚠ BEFORE ANY TILE CAN BECOME RESIDENT. The tile arrays need a renderer, which may not
  //exist at map load, and a tile cached without a layer would be bound to the shader as
  //some other tile's layer index -- terrain that is wrong in a plausible way rather than
  //visibly broken. Cheap once built (a property read).
  if(!this._tileArrays) this._ensureTileArrays();
  //Same lazy-retry shape, for the same reason: adoptExportedLighting runs at map load and a
  //standalone runtime may not have a renderer yet, which would leave the bake uploaded to two
  //DataTextures that nothing samples.
  //This is the world's renderer: the small fields the shaders read are packed on it. (Each material
  //checks again as it draws, for a sibling that writes a field after this.)
  if(ALand.runtime.FieldAtlas) ALand.runtime.FieldAtlas.flush(this.sceneEl && this.sceneEl.renderer, true);
  //Residency changed under a patch that kept its node? Re-resolve its layers. See the banner.
  this._refreshTileLayers();
  if(this._lightTex && !this._lightArray){
    this._buildLightArray(this._lightTex.image.width, this._lightTex.image.height);
    if(this._lightArray) this._applyLightingUniformsAll();
  }

  this.camera.getWorldPosition(this._tmpCamPos);

  if(this._motionInitialized){
    var camDelta = this._tmpCamPos.distanceTo(this._lastCamPos);
    this._motionFactor = Math.min(1, this._motionFactor * 0.9 + camDelta * 0.01);
  } else {
    this._motionInitialized = true;
  }
  this._lastCamPos.copy(this._tmpCamPos);

  //Kit roads flatten the material relief under their pieces: keep the camera-centred field
  //current (RouteMeshBuilder.reliefTick — free unless the roads changed or the camera wandered).
  var RMBt = ALand.runtime.RouteMeshBuilder;
  if(RMBt && RMBt.reliefTick && this._roadRelief) RMBt.reliefTick(this, this._tmpCamPos.x, this._tmpCamPos.z);

  //Sort placed objects into their LOD levels. Free unless something actually has levels, and
  //self-throttled on camera translation inside — see ObjectInstancer.tickLod.
  if(this._objectInstancer && this._objectInstancer.tickLod){
    this._objectInstancer.tickLod(this._tmpCamPos, this.camera);
  }

  //Collision shapes, ahead of the first visitor's first step (ObjectPhysics.warm: a few ms a frame, nothing once done).
  var OPw = ALand.runtime.ObjectPhysics;
  if(OPw && OPw.enabled && OPw.warm && (this._objectInstancer || this._routeMeshGroup)) OPw.warm(this._objectInstancer || null, 4);

  //Spend a shadow-map pass only when something asked for one (invalidateLightShadows). Three
  //clears needsUpdate itself once it has rendered, so setting it is the whole handoff — but do
  //it AFTER tickLod, which is one of the things that can dirty it.
  if(this._lightShadowsDirty){
    this._lightShadowsDirty = false;
    var rend = this.sceneEl && this.sceneEl.renderer;
    if(rend && rend.shadowMap && rend.shadowMap.enabled) rend.shadowMap.needsUpdate = true;
    //(a visitor's shadow-casting torch asks for a pass every frame, and holds the placed lights' own maps
    //still between these: runtime/objects/DynamicLights.js, SHADOWS)
    if(this.onLightShadowsDirty) this.onLightShadowsDirty();
  }

  //Impression window uniforms track the avatar every frame while a field is live
  //(cheap value writes; the texture upload only happens on real stamps/relaxation).
  if(this._impressionField){
    for(var ipi = 0; ipi < this.patches.length; ipi++){
      this._applyImpressionUniforms(this.patches[ipi].material);
    }
    //and the objects' tops: the wet prints a sole left on a rock or a deck (ObjectMaterial PRINT_GLSL)
    var OMp = ALand.runtime.ObjectMaterial;
    if(OMp && OMp.setPrintWindows){
      var ptex = this._impressionField.ensureTextures(this.sceneEl && this.sceneEl.renderer);
      OMp.setPrintWindows(ptex, this._impressionField);
    }
  }

  var camX = this._tmpCamPos.x;
  var camZ = this._tmpCamPos.z;

  var src = this.heightSource;
  var tileSize = src.tileSize;
  var maxLod = src.maxLod;
  var tileMath = ALand.core.tileMath;
  var bands = this.lodBands;
  var worldBounds = this.mapJson.bounds.size;

  //Quadtree node selection. Start at the maxLod "root" node(s) covering the
  //world and recurse down: if the camera is far enough that this node's LOD
  //is acceptable (desiredLod >= node.lod), render it; otherwise split into
  //4 children at lod-1 and recurse — continuing BELOW lod 0 into sub-tile
  //nodes (negative lods) so near-field vertex density keeps doubling without
  //inflating the per-patch grid. Guarantees exactly one node per world
  //region (no boundary holes).
  var camY = this._tmpCamPos.y;
  //These feed the vertex shader's u_verticalOffset/u_verticalScale, i.e. the
  //stored-[0,1] → metres decode, so they are the ENCODING. Changing the authoring
  //range must never move a vertex.
  var vRange = ALand.core.heightEncoding(this.mapJson);
  var vOffset = vRange[0];
  var vScale = vRange[1] - vRange[0];
  //And this one is the MEASURED ground ceiling, for the altitude term only — a different
  //question with a different answer (see _reliefTop).
  var reliefTop = this._reliefTop();

  var neededNodes = {};
  var rootLodWorldSize = tileSize * (1 << maxLod);
  var rootCountX = Math.max(1, Math.ceil(worldBounds[0] / rootLodWorldSize));
  var rootCountZ = Math.max(1, Math.ceil(worldBounds[1] / rootLodWorldSize));
  for(var ry = 0; ry < rootCountZ; ry++){
    for(var rx = 0; rx < rootCountX; rx++){
      this._collectNeededNodes(neededNodes, maxLod, rx, ry, camX, camY, camZ, tileSize, worldBounds, bands, reliefTop);
    }
  }

  //Stream each needed node's backing tile (sub-tile nodes share their LOD-0
  //ancestor tile) AND its parent node's tile — the morph blend target,
  //required before the node may render (see _parentTileForNode).
  var self = this;
  Object.keys(neededNodes).forEach(function(key){
    var n = neededNodes[key];
    var tile = self._tileForNode(n);
    var prio = 100 / (1 + n.distance);
    self._enqueueTile(tile.lod, tile.x, tile.y, prio);
    var ptile = self._parentTileForNode(n);
    if(ptile) self._enqueueTile(ptile.lod, ptile.x, ptile.y, prio * 0.9);
    var gtile = self._grandTileForNode(n);
    if(gtile) self._enqueueTile(gtile.lod, gtile.x, gtile.y, prio * 0.85);
  });

  //Prefetch ahead of quadtree splits. When a node crosses its split
  //distance its four children need their backing tiles IMMEDIATELY — the
  //atomic swap holds the parent until they load, and by then the camera is
  //inside the finer band, so the children spawn mid-morph instead of
  //collapsed: the visible "approach, then pop" artifact. Fetching the
  //children's tiles at 1.5x the split distance hides the download latency.
  //Only lod >= 1 splits fetch anything new (children of lod <= 0 nodes all
  //share their LOD-0 ancestor tile, already cached). Half priority so
  //prefetches never starve tiles needed for current coverage.
  Object.keys(neededNodes).forEach(function(key){
    var n = neededNodes[key];
    if(n.lod < 1) return;
    var bandIdx = n.lod - self.minLod;
    if(bandIdx - 1 >= bands.length) return;
    var splitDist = bands[bandIdx - 1];
    if(n.distance >= splitDist * 1.5) return;
    var prio = 50 / (1 + n.distance);
    for(var cy = 0; cy <= 1; cy++){
      for(var cx = 0; cx <= 1; cx++){
        var child = {lod: n.lod - 1, x: n.x * 2 + cx, y: n.y * 2 + cy};
        var cb = tileMath.tileBounds(child.x, child.y, child.lod, tileSize);
        if(cb.maxX <= 0 || cb.maxZ <= 0 || cb.minX >= worldBounds[0] || cb.minZ >= worldBounds[1]) continue;
        var ct = self._tileForNode(child);
        self._enqueueTile(ct.lod, ct.x, ct.y, prio);
      }
    }
  });

  //EVERY streamer _enqueueTile feeds must be ticked here. A queue that is filled and never
  //drained is not a slow tile — it is a permanent one, and the patch gate below requires the
  //INDEX halves to be resident before a node may render. Missing these two ticks meant a dist
  //build streamed heights and weights, satisfied nothing, and showed ZERO patches forever:
  //black screen, no errors, `FAILED: 0`, every tile fetched and cached.
  //
  //It never showed up in the editor because TextureCompositor writes the index halves into
  //their caches directly when it folds, so residency was satisfied without streaming. The
  //runtime has no compositor — streaming is the ONLY way those caches fill.
  this.heightStreamer.tick();
  this.splatStreamer.tick();
  this.splat2Streamer.tick();
  this.splatIdxStreamer.tick();
  this.splatIdx2Streamer.tick();

  //Reconcile visible patches — ATOMICALLY per region. A naive reconcile
  //releases a stale patch the moment the quadtree re-partitions, but its
  //replacement nodes' backing tiles may still be streaming; the region then
  //renders as a hole (sky shows through) for a few frames — visible as
  //terrain "flashing" during camera motion. Instead, group each stale patch
  //with the pending nodes that overlap its footprint and swap the whole
  //group only once EVERY pending node in it is loaded: release + create
  //happen in the same tick, so no rendered frame ever lacks coverage.
  //Pending nodes overlapping no stale patch are fresh horizon coverage and
  //create as soon as they load (nothing was there to flicker).
  var stillNeeded = {};
  var stalePatches = [];
  for(var i = this.patches.length - 1; i >= 0; i--){
    var p = this.patches[i];
    var pid = p.lod + ':' + p.tileX + ':' + p.tileY;
    if(neededNodes[pid]){
      stillNeeded[pid] = true;
    } else {
      stalePatches.push({
        patch: p,
        bounds: tileMath.tileBounds(p.tileX, p.tileY, p.lod, tileSize),
        comp: -1
      });
    }
  }

  //⚠⚠ TOUCH WHAT IS STILL ON SCREEN. The loop below deliberately skips nodes whose
  //assignment did not change (`if(stillNeeded[key]) return`), and its cache.get() calls are
  //what double as the LRU touch -- so a STATIONARY patch's tiles are never touched again and
  //drift to the front of the eviction queue while still being drawn. Compile's whole-world
  //fold then floods the caches and evicts them, their layers go to other tiles, and the
  //patches render somebody else's ground: the world chops into squares with hard jumps.
  //
  //A few hundred Map lookups a frame, and it restores the invariant the comment down there
  //already assumes.
  for(var t0 = 0; t0 < this.patches.length; t0++){
    var tp = this.patches[t0];
    if(tp._splatTileId == null) continue;
    this.heightCache.touch(tp._splatTileId);
    this.splatCache.touch(tp._splatTileId);
    this.splat2Cache.touch(tp._splatTileId);
    this.splatIdxCache.touch(tp._splatTileId);
    this.splatIdx2Cache.touch(tp._splatTileId);
    if(tp._parentSplatTileId != null){
      this.heightCache.touch(tp._parentSplatTileId);
      this.splatCache.touch(tp._parentSplatTileId);
      this.splat2Cache.touch(tp._parentSplatTileId);
      this.splatIdxCache.touch(tp._parentSplatTileId);
      this.splatIdx2Cache.touch(tp._parentSplatTileId);
    }
    if(tp._grandTileId != null) this.heightCache.touch(tp._grandTileId);
  }

  var pendingNodes = [];
  Object.keys(neededNodes).forEach(function(key){
    if(stillNeeded[key]) return;
    var n = neededNodes[key];
    var tile = self._tileForNode(n);
    var tileIdInt = tileMath.tileId(tile.lod, tile.x, tile.y);
    //"Loaded" = this node's backing tile AND its morph-target (parent) tile,
    //both with their splat halves, AND the stage-2 (grandparent) height tile.
    //Rendering without the parent tile would force a self-fallback morph that
    //pops at the LOD swap; without the grand tile, stage 2 would collapse
    //geometry onto parent-tile heights instead of the grandparent's. Grand
    //splat is NOT required — stage 2 is vertex-geometry only.
    var parentTile = self._parentTileForNode(n);
    var parentIdInt = parentTile ? tileMath.tileId(parentTile.lod, parentTile.x, parentTile.y) : null;
    var grandTile = self._grandTileForNode(n);
    var grandIdInt = grandTile ? tileMath.tileId(grandTile.lod, grandTile.x, grandTile.y) : null;
    //Index halves join the gate for the same reason the weight halves are in it: a texel
    //whose weights arrived but whose ids didn't would paint material 0 (or the fallback)
    //over the whole node for a frame or two — a far louder artifact than waiting.
    //
    //A compositor PLACEHOLDER does NOT satisfy the gate. It is an empty slot waiting to be
    //folded, and counting it as resident is how a tile came up flat u_fallbackColor right
    //after a project load: the placeholder passed this check, _idxLayersFor handed the
    //shader the all-255 empty pair, and every slot was rejected. Both routes out of the
    //placeholder state (the fold clears the tag; the disk tile replaces the entry) flip
    //this to true, so nothing waits forever.
    //get() (not has()) because this is also the LRU touch that keeps a tile the quadtree is
    //actively using off the eviction block.
    var halfResident = function(source, cache, idInt){
      if(!source) return true;
      return !!cache.get(idInt) && !cache.isPlaceholder(idInt);
    };
    var splatResident = function(idInt){
      return halfResident(self.splatSource,     self.splatCache,     idInt) &&
             halfResident(self.splat2Source,    self.splat2Cache,    idInt) &&
             halfResident(self.splatIdxSource,  self.splatIdxCache,  idInt) &&
             halfResident(self.splatIdx2Source, self.splatIdx2Cache, idInt);
    };
    var loaded = !!self.heightCache.get(tileIdInt) &&
                 splatResident(tileIdInt) &&
                 (parentIdInt === null ||
                   (!!self.heightCache.get(parentIdInt) && splatResident(parentIdInt))) &&
                 (grandIdInt === null || !!self.heightCache.get(grandIdInt));
    pendingNodes.push({
      node: n,
      tile: tile,
      tileIdInt: tileIdInt,
      parentTile: parentTile,
      parentIdInt: parentIdInt,
      grandTile: grandTile,
      grandIdInt: grandIdInt,
      loaded: loaded,
      comp: -1,
      bounds: tileMath.tileBounds(n.x, n.y, n.lod, tileSize)
    });
  });

  var rectsOverlap = function(a, b){
    return a.minX < b.maxX && a.maxX > b.minX && a.minZ < b.maxZ && a.maxZ > b.minZ;
  };

  //Connected components over the stale↔pending overlap graph. Both sets are
  //quadtree partitions of the world, so a component is a small subtree
  //region (1 parent ↔ its 4 children, or a chain where the re-tiling crosses
  //LOD boundaries); patch counts are a few dozen, so the O(S·P) sweeps are
  //negligible.
  var nComp = 0;
  for(var s0 = 0; s0 < stalePatches.length; s0++){
    if(stalePatches[s0].comp !== -1) continue;
    var comp = nComp++;
    stalePatches[s0].comp = comp;
    var compQueue = [stalePatches[s0]];
    while(compQueue.length > 0){
      var sp = compQueue.pop();
      for(var q = 0; q < pendingNodes.length; q++){
        var pt = pendingNodes[q];
        if(pt.comp !== -1 || !rectsOverlap(sp.bounds, pt.bounds)) continue;
        pt.comp = comp;
        for(var r = 0; r < stalePatches.length; r++){
          if(stalePatches[r].comp === -1 && rectsOverlap(pt.bounds, stalePatches[r].bounds)){
            stalePatches[r].comp = comp;
            compQueue.push(stalePatches[r]);
          }
        }
      }
    }
  }

  var compLoaded = [];
  for(var c = 0; c < nComp; c++) compLoaded.push(true);
  for(var q1 = 0; q1 < pendingNodes.length; q1++){
    if(pendingNodes[q1].comp !== -1 && !pendingNodes[q1].loaded){
      compLoaded[pendingNodes[q1].comp] = false;
    }
  }

  //Coarsest stale LOD per component, to tell swap direction below: a pending
  //node finer than its component's stale patch is a SPLIT (candidate for the
  //spawn-collapse morph floor); a coarser one is a merge, which must NOT be
  //floored — a merge-spawned parent lives naturally mid-morph against its
  //grandparent, and flooring it would momentarily render grandparent data.
  var compMaxStaleLod = [];
  for(var c2 = 0; c2 < nComp; c2++) compMaxStaleLod.push(-Infinity);
  for(var s2 = 0; s2 < stalePatches.length; s2++){
    var scomp = stalePatches[s2].comp;
    if(scomp !== -1 && stalePatches[s2].patch.lod > compMaxStaleLod[scomp]){
      compMaxStaleLod[scomp] = stalePatches[s2].patch.lod;
    }
  }

  //Release stale patches whose entire replacement region is ready; the loop
  //below creates those replacements in this same tick.
  for(var s1 = 0; s1 < stalePatches.length; s1++){
    if(compLoaded[stalePatches[s1].comp]) this._releasePatch(stalePatches[s1].patch);
  }

  //How much of the wanted quadtree is still unbuilt, for streamState() — a loading screen's
  //"is the ground in" question. Counted here because this is the one place that knows a node
  //is held back rather than merely new.
  var unbuilt = 0;
  pendingNodes.forEach(function(pn){
    if(!pn.loaded){ unbuilt++; return; } //backing tiles still streaming
    if(pn.comp !== -1 && !compLoaded[pn.comp]){ unbuilt++; return; } //stale patch still covers this region
    var heightTile = self.heightCache.get(pn.tileIdInt);
    var splatTile = self.splatSource ? self.splatCache.get(pn.tileIdInt) : null;
    var splat2Tile = self.splat2Source ? self.splat2Cache.get(pn.tileIdInt) : null;
    var n = pn.node;

    //Morph distances. Bands are indexed from minLod; nodes past the last
    //band (top LOD) don't morph — no parent to collapse into — so leave the
    //1e9 defaults. The morph COMPLETES 8% inside the swap distance: between
    //morphEnd and the band edge the node renders fully collapsed (already
    //identical to the parent), so a swap that lands a few frames late —
    //streaming hiccup, cache miss — still exchanges matching geometry.
    //
    //Stage 2 runs the PARENT lod's band with the same formula: a split
    //creates all four children at the finer lod, so a far child can be
    //over-refined for its own distance; clamped at one collapse it froze at
    //parent density while true parent-lod neighbours kept morphing — hard
    //square density edges, cracks (distant flicker on painted relief) and
    //two-level pops at swaps. Running the parent band makes an over-refined
    //child render exactly what a true parent-lod patch renders at the same
    //distance, in both swap directions.
    //
    //The 0.2 morph-zone factor (was 0.3) is load-bearing: an over-refined
    //child can reach out to splitDist + parentDiagonal ≈ 3.26x its own band
    //end, and a true grandparent-lod neighbour there must still be UNMORPHED
    //for the seam to close. morphStart two bands up = (0.92*4 - f*2)*band;
    //f=0.2 gives 3.28 >= 3.26 (f=0.3's 3.08 left a mismatch annulus).
    var morphStart, morphEnd, morphStart2, morphEnd2;
    var bandIdx = n.lod - self.minLod;
    if(bandIdx < bands.length){
      var bandMax = bands[bandIdx];
      var bandMin = (bandIdx > 0) ? bands[bandIdx - 1] : 0;
      morphEnd = bandMax * 0.92;
      morphStart = morphEnd - (bandMax - bandMin) * 0.2;
    }
    if(bandIdx + 1 < bands.length){
      morphEnd2 = bands[bandIdx + 1] * 0.92;
      morphStart2 = morphEnd2 - (bands[bandIdx + 1] - bands[bandIdx]) * 0.2;
    }

    //Spawn-collapse floor for LATE splits. When the camera outruns streaming
    //(fast flight, cache miss) the children of a split spawn with the camera
    //already inside their morph band — distance-driven morphT < 1, so the
    //finer grid pops in mid-morph. Detect that case and spawn the children
    //fully collapsed to the parent (u_morphFloor = 1: identical geometry,
    //heights, macro normal, and splat to the patch being replaced), then
    //decay the floor to 0 over morphCatchupMs — the new detail eases in
    //instead of popping. Split-direction only (see compMaxStaleLod above);
    //fresh horizon coverage (comp === -1) had nothing on screen to pop from.
    var isSplit = pn.comp !== -1 && compMaxStaleLod[pn.comp] > n.lod;
    var spawnCollapsed = isSplit && morphEnd !== undefined && n.distance < morphEnd;

    //Parent NODE's backing tile + rect for the morph-zone blend (heights,
    //macro normal, AND splat weights). Guaranteed cached by the loaded
    //check above whenever _parentTileForNode returned one. Null = the morph
    //target is this node's own tile (sub-tile nodes) or the node doesn't
    //morph (top band / maxLod); CDLODPatch then binds self, which is the
    //CORRECT target for sub-tile nodes — their parent shares the tile.
    //LAYERS, not textures. A parent tile is literally the same cache entry some coarser
    //patch binds as its OWN tile -- which is exactly why the whole family collapses into one
    //array: there was never anything to copy, only an index to pass. -1 means "no parent
    //tile is resident"; CDLODPatch then falls back to self, and the morph is a no-op.
    var parentHeightLayer = -1;
    var parentSplatLayer = -1;
    var parentSplat2Layer = -1;
    var parentSplatIdxLayer = -1;
    var parentSplatIdx2Layer = -1;
    var parentOrigin = null;
    var parentWorldSize = 0;
    if(pn.parentTile){
      var parentTile = self.heightCache.get(pn.parentIdInt);
      if(parentTile){
        var pb = tileMath.tileBounds(pn.parentTile.x, pn.parentTile.y, pn.parentTile.lod, tileSize);
        parentHeightLayer = (parentTile.layer >= 0) ? parentTile.layer : -1;
        parentOrigin = [pb.minX, pb.minZ];
        parentWorldSize = pb.maxX - pb.minX;
        if(self.splatSource){
          var pSplat = self.splatCache.get(pn.parentIdInt);
          if(pSplat && pSplat.layer >= 0) parentSplatLayer = pSplat.layer;
        }
        if(self.splat2Source){
          var pSplat2 = self.splat2Cache.get(pn.parentIdInt);
          if(pSplat2 && pSplat2.layer >= 0) parentSplat2Layer = pSplat2.layer;
        }
        var pIdx = self._idxLayersFor(pn.parentIdInt);
        parentSplatIdxLayer = pIdx.idx;
        parentSplatIdx2Layer = pIdx.idx2;
      }
    }

    //Grandparent height tile for morph stage 2 (guaranteed cached by the
    //loaded check whenever _grandTileForNode returned one). Null = deep
    //sub-tile node or no stage 2; CDLODPatch falls back to the parent
    //binding, which for sub-tile nodes IS the correct grand target.
    var grandHeightLayer = -1;
    var grandOrigin = null;
    var grandWorldSize = 0;
    if(pn.grandTile){
      var grandTileObj = self.heightCache.get(pn.grandIdInt);
      if(grandTileObj){
        var gb = tileMath.tileBounds(pn.grandTile.x, pn.grandTile.y, pn.grandTile.lod, tileSize);
        grandHeightLayer = (grandTileObj.layer >= 0) ? grandTileObj.layer : -1;
        grandOrigin = [gb.minX, gb.minZ];
        grandWorldSize = gb.maxX - gb.minX;
      }
    }

    var tb = tileMath.tileBounds(pn.tile.x, pn.tile.y, pn.tile.lod, tileSize);
    var ownIdx = self._idxLayersFor(pn.tileIdInt);
    var patch = self._acquirePatch();
    //⚠ THE TERRAIN IS A CASTER NOW, so the patch SET is part of the shadow map's input the way
    //the object set is. A cascade re-renders when the sun turns or the camera crosses one of
    //its texels — neither of which happens when a tile finishes STREAMING while the camera
    //stands still, and the map would then hold ground that is no longer what is drawn.
    //Marking is cheap (a key, not a render) and the schedule still amortizes one cascade a
    //frame, so a burst of patch assignments costs one re-render, not one each.
    self.invalidateTerrainShadows();
    patch.setTile({
      lod: n.lod,
      x: n.x,
      y: n.y,
      nodeOrigin: [pn.bounds.minX, pn.bounds.minZ],
      nodeSize: pn.bounds.maxX - pn.bounds.minX,
      tileOrigin: [tb.minX, tb.minZ],
      tileWorldSize: tb.maxX - tb.minX,
      texelSize: 1 / tileSize,
      heightLayer: heightTile.layer,
      parentHeightLayer: parentHeightLayer,
      parentOrigin: parentOrigin,
      parentWorldSize: parentWorldSize,
      splatLayer: (splatTile && splatTile.layer >= 0) ? splatTile.layer : -1,
      parentSplatLayer: parentSplatLayer,
      splat2Layer: (splat2Tile && splat2Tile.layer >= 0) ? splat2Tile.layer : -1,
      parentSplat2Layer: parentSplat2Layer,
      splatIdxLayer: ownIdx.idx,
      splatIdx2Layer: ownIdx.idx2,
      parentSplatIdxLayer: parentSplatIdxLayer,
      parentSplatIdx2Layer: parentSplatIdx2Layer,
      splatTileId: pn.tileIdInt,
      parentSplatTileId: pn.parentIdInt,
      grandTileId: pn.grandIdInt,
      verticalOffset: vOffset,
      verticalScale: vScale,
      //The SAME value _collectNeededNodes used above. It has to be — the vertex shader
      //recomputes the morph distance per vertex and the two must land in the same band.
      reliefTop: reliefTop,
      morphStart: morphStart,
      morphEnd: morphEnd,
      morphStart2: morphStart2,
      morphEnd2: morphEnd2,
      grandHeightLayer: grandHeightLayer,
      grandOrigin: grandOrigin,
      grandWorldSize: grandWorldSize,
      displacementScale: self._displacementForLod(n.lod, tileSize),
      parentDisplacementScale: self._displacementForLod(n.lod + 1, tileSize),
      grandDisplacementScale: self._displacementForLod(n.lod + 2, tileSize),
      spawnCollapsed: spawnCollapsed,
      spawnTime: time
    });
  });
  this._streamState = { needed: Object.keys(neededNodes).length, unbuilt: unbuilt };

  //Push camera position into uniforms for the morph calc, and decay any
  //spawn-collapse morph floors toward 0.
  //
  //⚠⚠ AND MEASURE HOW FAR THE DRAWN SURFACE HAS MOVED SINCE THE SUN CASCADES LAST SAW IT.
  //The terrain is its own caster now, through a twin that shares these very uniforms by
  //identity, so `morphT` is an INPUT to the shadow map — and the two staleness signals that
  //already exist are both blind to it (CDLODPatch.morphSensitivity has the argument). The
  //symptom is banded acne on a high camera; it does not show at ground level because the
  //0.39 cm pivot texel re-renders everything every frame down there anyway.
  //
  //⚠⚠⚠ AND THE GATE IS PER CASCADE, IN METRES AGAINST THAT CASCADE'S TEXEL. It used to be one
  //number for all three: the worst morphT drift of any patch, so a 16 m patch beside the camera
  //(morph zones are 4 m wide at every band: 0.25 per metre) re-rendered the 1 km cascade, whose
  //texel is 25 cm, every 8 cm of camera motion -- i.e. every frame of a walk or an orbit, a
  //4096² pass each (measured on greenfield: cascades 9 -> 18 ms while the camera moved). What a
  //cascade can see is how far the morph moves the GEOMETRY: at most drift x vertex spacing
  //(patch size / patchResolution), and morphSensitivity falls as patches grow, so that tops out
  //near 6 cm per metre of camera motion whatever the patch. Each cascade re-renders when that
  //reaches MORPH_TEXELS of its own texel, over the patches inside its box: every ~6 cm for the
  //near cascade (where the old gate was), ~19 cm for the middle one, ~2 m for the far one.
  //MORPH_TEXELS = 32 x shadowMorphEps keeps cascade 0 on the old threshold, and eps >= 1 is
  //still the off switch.
  var floorMoving = false, k;
  var camDy = Math.max(this._tmpCamPos.y - reliefTop, 0);   //terrain.vert's altitude term
  var csmC = this.sunCSM && this.sunCSM.cascades;
  var nC = csmC ? csmC.length : 0;
  var dispPerM = [], morphSens = 0, ci;
  for(ci = 0; ci < nC; ci++) dispPerM.push(0);
  var res = this.patchResolution || 128;
  for(k = 0; k < this.patches.length; k++){
    var pk = this.patches[k];
    pk.setCameraPos(this._tmpCamPos);
    //TRUE only on the frames a spawn-collapse floor actually moved — see updateMorphFloor.
    if(pk.updateMorphFloor(time, this.morphCatchupMs)) floorMoving = true;
    var sk = pk.morphSensitivity(this._tmpCamPos, camDy);
    if(sk > morphSens) morphSens = sk;
    if(!(sk > 0) || !nC) continue;
    var pu = pk.material.uniforms, psz = pu.u_patchSize.value;
    var pox = pu.u_patchOrigin.value.x, poz = pu.u_patchOrigin.value.y;
    var pnx = Math.max(pox - this._tmpCamPos.x, 0, this._tmpCamPos.x - (pox + psz));
    var pnz = Math.max(poz - this._tmpCamPos.z, 0, this._tmpCamPos.z - (poz + psz));
    var pd = Math.sqrt(pnx * pnx + pnz * pnz);
    var disp = sk * psz / res;
    for(ci = 0; ci < nC; ci++){
      //Inside the cascade's box (its half-diagonal), or it is not drawn into it at all.
      if(pd < csmC[ci].cfg.extent * 0.75 && disp > dispPerM[ci]) dispPerM[ci] = disp;
    }
  }
  //Distance from the camera position each cascade was last refreshed for, in the same (x, z, dy)
  //metric terrain.vert morphs by — a straight line, not a path length: morphT is a function
  //of WHERE the camera is, so wandering back to the same spot is not stale.
  var refs = this._shadowMorphCams || (this._shadowMorphCams = []);
  var MORPH_TEXELS = 32 * this.shadowMorphEps;
  var drift0 = 0;
  for(ci = 0; ci < nC; ci++){
    var mref = refs[ci] || (refs[ci] = {x: NaN, dy: 0, z: 0});
    var moved = 0;
    if(mref.x === mref.x){
      var mdx = this._tmpCamPos.x - mref.x, mdz = this._tmpCamPos.z - mref.z;
      var mdy = camDy - mref.dy;
      moved = Math.sqrt(mdx * mdx + mdz * mdz + mdy * mdy);
    }
    var texelM = csmC[ci].cfg.extent / csmC[ci].cfg.mapSize;
    var driftTexels = moved * dispPerM[ci] / texelM;
    if(ci === 0) drift0 = driftTexels / Math.max(MORPH_TEXELS, 1e-9) * this.shadowMorphEps;
    //⚠ `eps >= 1` IS THE OFF SWITCH FOR THE WHOLE GATE, floor included.
    if(this.shadowMorphEps < 1 && (floorMoving || mref.x !== mref.x || driftTexels > MORPH_TEXELS)){
      this.invalidateTerrainShadows(ci);
      mref.x = this._tmpCamPos.x; mref.z = this._tmpCamPos.z; mref.dy = camDy;
      if(ci === 0) drift0 = 0;
    }
  }
  //Reported through ALand.debug.csmTune().terrainMorph, in the old units (cascade 0's).
  this._shadowMorphDrift = drift0;
  this._shadowMorphSens = morphSens;

  //The objects' sun shadow. Cheap by construction: it re-renders a cascade only when the
  //sun turned, the camera crossed a snapped texel, or an object changed — see TerrainSunCSM.
  this._tickSunShadows();
};

ALand.runtime.director.TerrainDirector.prototype.isReady = function(){
  return this._ready;
};

//Has the ground the camera wants actually arrived? `isReady` only means map.json parsed; this
//means every node the quadtree wants is built from real tiles and nothing is still in flight.
//{ settled, needed, unbuilt, inFlight } — `settled` is false until the first selection runs.
ALand.runtime.director.TerrainDirector.prototype.streamState = function(){
  var st = this._streamState;
  var inFlight = 0;
  [this.heightStreamer, this.splatStreamer, this.splat2Streamer,
   this.splatIdxStreamer, this.splatIdx2Streamer].forEach(function(s){
    if(s && s.pendingCount) inFlight += s.pendingCount();
  });
  if(!this._ready || !st) return { settled: false, needed: 0, unbuilt: 0, inFlight: inFlight };
  return { settled: st.needed > 0 && st.unbuilt === 0 && inFlight === 0,
           needed: st.needed, unbuilt: st.unbuilt, inFlight: inFlight };
};

//Editor hook (Phase E). Raycast from normalized device coords against the
//currently-visible terrain patches. Returns {worldX, worldZ, point} or null
//if the ray missed all patches. Reuses a module-singleton Raycaster + Vector2
//to keep this allocation-free in a tight paint loop.
ALand.runtime.director._tmpRaycaster = new THREE.Raycaster();
ALand.runtime.director._tmpNDC = new THREE.Vector2();
//We do NOT use THREE.Raycaster.intersectObjects here: terrain elevation is
//applied entirely in the vertex shader (the CPU BufferGeometry is a flat y=0
//grid — see CDLODPatch + shaders.js v_worldPos), so a mesh raycast would hit
//"sea level" and drift in XZ over raised ground (the classic "GPU displacement
//is invisible to the raycaster" problem). Instead we sphere-trace the camera
//ray against the REAL heightfield via getHeightAt() (decoded CPU heights).
ALand.runtime.director._tmpRayPos = new THREE.Vector3();
ALand.runtime.director.TerrainDirector.prototype.raycastTerrain = function(ndcX, ndcY){
  if(!this._ready || this.patches.length === 0) return null;
  var rc = ALand.runtime.director._tmpRaycaster;
  var ndc = ALand.runtime.director._tmpNDC;
  ndc.set(ndcX, ndcY);
  rc.setFromCamera(ndc, this.camera);   //pure camera math → ray origin + dir
  var o = rc.ray.origin, d = rc.ray.direction;

  var MAX_DIST = 30000, MIN_STEP = 1.0, EPS = 0.25, MAX_ITERS = 400;
  var t = 0, prevT = 0, prevDiff = o.y - this.getHeightAt(o.x, o.z);
  if(prevDiff < 0) return null;   //camera already below the surface
  for(var i = 0; i < MAX_ITERS && t < MAX_DIST; i++){
    var px = o.x + d.x * t, py = o.y + d.y * t, pz = o.z + d.z * t;
    var h = this.getHeightAt(px, pz);
    var diff = py - h;
    if(diff <= EPS){
      //Crossed the surface between prevT and t — bisect for a clean XZ/Y.
      var lo = prevT, hi = t;
      for(var b = 0; b < 12; b++){
        var mt = (lo + hi) * 0.5;
        var mx = o.x + d.x * mt, mz = o.z + d.z * mt;
        if((o.y + d.y * mt) - this.getHeightAt(mx, mz) > 0) lo = mt; else hi = mt;
      }
      var ft = (lo + hi) * 0.5;
      var p = ALand.runtime.director._tmpRayPos;
      p.set(o.x + d.x * ft, this.getHeightAt(o.x + d.x * ft, o.z + d.z * ft), o.z + d.z * ft);
      return {worldX: p.x, worldZ: p.z, point: p};
    }
    prevT = t; prevDiff = diff;
    //Sphere-trace: step a fraction of the height gap (halved to stay
    //conservative on up-slopes), never below one heightmap texel.
    t += Math.max(diff * 0.5, MIN_STEP);
  }
  return null;
};

//CPU height truth: BILINEAR sample of the FINEST resident tile. Bilinear matches
//the render pipeline — HeightmapDecoder builds LinearFilter Float32 textures and
//the vertex shader interpolates them — so raycasts, object drops, and overlays sit
//on the rendered surface instead of the half-texel stair-steps nearest sampling
//gave. Edge-aligned bake (pixel 0 ON the min edge, N-1 ON the max edge) means all
//four taps clamp inside one tile yet stay continuous across tile seams (border
//texels are shared with the neighbour). Finest-first: coarser fallbacks are the
//band-limited (box-filtered) derivation of the same edits over the decimated disk
//base, so a residency change shifts the answer by at most the sub-texel detail the
//coarse lod cannot represent — never by a divergent edit path.
//
//ALLOCATION-FREE, AND MEMOISED ON THE LAST TILE. This is the single hottest read in the runtime —
//the object instancer takes five to ten samples per placed instance whenever the ground moves, the
//navmesh ground query takes four, and the CSM relief provider takes up to 81 per frame — and it
//used to mint two objects per call and re-walk the map's vertical range each time.
//
//The memo is the bigger win of the two. Every one of those callers samples a TIGHT CLUSTER: four
//corners of one object's footprint, four neighbours of one point, a grid inside one cascade. Those
//land in the same tile essentially always, so remembering the last resolved tile turns the LOD
//walk, the tile-id hash and the cache lookup into one integer compare. It is a pure cache: on a
//hit it runs the identical bilinear arithmetic over the identical buffer, so the answer is
//bit-for-bit what the cold path returns. `_heightMemo` is cleared whenever residency changes
//(see _invalidateHeightMemo), because a finer tile arriving legitimately sharpens the answer.
//⚠⚠ `miss` IS WHAT THIS RETURNS WHEN NO TILE ANSWERS, AND THE DEFAULT IS A LIE THAT LOOKS LIKE
//DATA. Zero is the right answer for a caller that just wants a number to stand on (physics, the
//camera, a ground drop), and it has been the only answer since this was written — but it is a
//FINITE, PLAUSIBLE height, and a caller that AGGREGATES samples cannot tell it apart from real
//ground at sea level. The sun CSM's ground-plane fit learned that the hard way (2026-08-26): a
//few unloaded samples in its grid dragged the fitted plane down and tilted it, the plane came out
//ABOVE the terrain on the far side, and the whole cascade flashed black the moment the camera
//moved somewhere the outer ring was not resident. Pass NaN (or any sentinel) to be told.
ALand.runtime.director.TerrainDirector.prototype.getHeightAt = function(worldX, worldZ, miss){
  if(miss === undefined) miss = 0;
  if(!this._ready) return miss;
  var src = this.heightSource;
  var tileMath = ALand.core.tileMath;
  var tp = this._htp || (this._htp = { x: 0, y: 0 });
  var b = this._hb || (this._hb = { minX: 0, minZ: 0, maxX: 0, maxZ: 0 });
  var memo = this._heightMemo;

  //NOT cached. It looks like an obvious per-sample saving, but heightEncoding is three property
  //reads and allocates nothing in the common case, while the encoding is routinely edited IN
  //PLACE on the same mapJson object — so any cache keyed on mapJson identity goes stale and every
  //height in the world comes back decoded against the old span.
  var vr = ALand.core.heightEncoding(this.mapJson);

  //The memo is only safe over a cache that REPORTS residency changes, because it holds a direct
  //reference to a tile's decoded buffer. A cache without a numeric `version` (a test double, an
  //embedder's own) gets the cold path every time — slower, never wrong.
  var ver = this.heightCache.version;
  var canMemo = typeof ver === 'number';

  //Fast path: the previous sample's tile still covers this point AND nothing has streamed in or
  //been evicted since.
  if(canMemo && memo && memo.version === ver &&
     worldX >= memo.minX && worldX < memo.maxX && worldZ >= memo.minZ && worldZ < memo.maxZ){
    return _alSampleTile(memo.tile, worldX, worldZ, memo.minX, memo.minZ, memo.maxX, memo.maxZ, vr);
  }

  for(var lod = 0; lod <= src.maxLod; lod++){
    tileMath.worldToTileInto(worldX, worldZ, lod, src.tileSize, tp);
    var id = tileMath.tileId(lod, tp.x, tp.y);
    var tile = this.heightCache.get(id);
    if(tile){
      tileMath.tileBoundsInto(tp.x, tp.y, lod, src.tileSize, b);
      //Remember it ONLY at the finest lod that answered. A coarse fallback is a legitimate answer
      //for this point but a bad memo: the next sample a metre away might have a lod-0 tile
      //resident, and serving it the coarse one would make the two disagree for no visible reason.
      if(lod === 0 && canMemo){
        this._heightMemo = { tile: tile, version: ver,
                             minX: b.minX, minZ: b.minZ, maxX: b.maxX, maxZ: b.maxZ };
      }
      return _alSampleTile(tile, worldX, worldZ, b.minX, b.minZ, b.maxX, b.maxZ, vr);
    }
  }
  return miss;
};

//The bilinear fetch itself, shared by the memo and the cold path so the two cannot drift.
function _alSampleTile(tile, worldX, worldZ, minX, minZ, maxX, maxZ, vr){
  var fx = (worldX - minX) / (maxX - minX) * (tile.width - 1);
  var fy = (worldZ - minZ) / (maxZ - minZ) * (tile.height - 1);
  if(fx < 0) fx = 0; else if(fx > tile.width - 1) fx = tile.width - 1;
  if(fy < 0) fy = 0; else if(fy > tile.height - 1) fy = tile.height - 1;
  var x0 = fx | 0, y0 = fy | 0;
  var x1 = x0 < tile.width - 1 ? x0 + 1 : x0;
  var y1 = y0 < tile.height - 1 ? y0 + 1 : y0;
  var tx = fx - x0, ty = fy - y0, W = tile.width, g = tile.data;
  //tile.data is the decoded height already normalised to [0,1]
  //(HeightmapDecoder upgraded from Uint8 0..255 to Float32 0..1).
  var raw = g[y0 * W + x0] * (1 - tx) * (1 - ty) + g[y0 * W + x1] * tx * (1 - ty)
          + g[y1 * W + x0] * (1 - tx) * ty       + g[y1 * W + x1] * tx * ty;
  return vr[0] + raw * (vr[1] - vr[0]);
}

//The same bilinear read, exported. An authoring caller that has resolved a tile ITSELF —
//the route carve's lod-0 ground, which composes a non-resident tile off disk rather than
//waiting for the camera to fly there — must read it with the identical arithmetic, or the
//ground it solves against and the ground getHeightAt reports disagree by the reconstruction
//filter. One producer; do not hand-roll a second bilinear.
ALand.runtime.director.sampleHeightTile = _alSampleTile;

//Which lod getHeightAt would answer from HERE: the finest resident tile covering the point, or
//null if nothing is resident at all. Same walk as getHeightAt above, and it exists so that
//callers who have to INVERT a height edit (the route carve recovering its pre-carve ground) can
//do the arithmetic at the resolution the height was actually read off, instead of assuming lod 0
//and being wrong by the difference wherever the world had not streamed in that far.
ALand.runtime.director.TerrainDirector.prototype.residentLodAt = function(worldX, worldZ){
  if(!this._ready) return null;
  var src = this.heightSource, tileMath = ALand.core.tileMath;
  var tp = this._rlp || (this._rlp = { x: 0, y: 0 });
  for(var lod = 0; lod <= src.maxLod; lod++){
    tileMath.worldToTileInto(worldX, worldZ, lod, src.tileSize, tp);
    if(this.heightCache.get(tileMath.tileId(lod, tp.x, tp.y))) return lod;
  }
  return null;
};

//Drop the memoised tile by hand. Residency changes are caught automatically via
//TileCache.version, so this is only for a caller that knows something the cache does not.
ALand.runtime.director.TerrainDirector.prototype._invalidateHeightMemo = function(){
  this._heightMemo = null;
};

//CPU surface normal: central differences over getHeightAt at fixed 1 m spacing —
//the navmesh/avatar ground query (slope, slide direction) and the object-drop align.
//Inherits getHeightAt's finest-resident-LOD semantics: the answer sharpens as tiles
//stream in, never diverges (coarser lods are box-filtered derivations of the same
//surface). The 1 m probe matches a footstep's support polygon; sub-metre roughness
//belongs to materials (displacement), not the walk surface.
ALand.runtime.director.TerrainDirector.prototype.getNormalAt = function(worldX, worldZ){
  if(!this._ready) return { x: 0, y: 1, z: 0 };
  var e = 1.0;
  var hL = this.getHeightAt(worldX - e, worldZ), hR = this.getHeightAt(worldX + e, worldZ);
  var hD = this.getHeightAt(worldX, worldZ - e), hU = this.getHeightAt(worldX, worldZ + e);
  var nx = hL - hR, ny = 2 * e, nz = hD - hU;
  var len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
  return { x: nx / len, y: ny / len, z: nz / len };
};

//Movement properties of the painted surface at a world point (the navmesh/avatar
//read): the material mask blended through core/movement's per-material resolve —
//{ staticFriction, kineticFriction, sinkDepthM, …, animTag } or null (no splat
//resident / no movement module). Same null-safe degrade contract as
//getMaterialMaskAt; callers fall back to movement.TABLE['default'] if they need an
//answer regardless.
ALand.runtime.director.TerrainDirector.prototype.getMovementAt = function(worldX, worldZ){
  var MV = ALand.core && ALand.core.movement;
  if(!MV) return null;
  var mask = this.getMaterialMaskAt(worldX, worldZ);
  if(!mask) return null;
  var mats = (this.mapJson && this.mapJson.materials) || [];
  var byName = this._matByName;
  if(!byName || this._matByNameSrc !== mats){
    byName = this._matByName = {};
    this._matByNameSrc = mats;
    for(var i = 0; i < mats.length; i++){
      if(mats[i] && typeof mats[i].name === 'string') byName[mats[i].name] = mats[i];
    }
  }
  var movs = [], weights = [];
  for(var name in mask){
    if(!mask.hasOwnProperty(name)) continue;
    movs.push(MV.resolveMovement(byName[name] || {}));
    weights.push(mask[name]);
  }
  if(!movs.length) return null;
  return MV.blend(movs, weights);
};

//Water at a world point: {depth, level (world Y), vx, vz, energy, type} or null
//(dry / no water export / tile not yet decoded — WaterReader warms its cache in the
//background, so per-frame callers get real answers within a frame or two). The first
//runtime read of the exported water tile stack; wade/swim classification lives on
//top of this in the navmesh queries.
ALand.runtime.director.TerrainDirector.prototype.getWaterAt = function(worldX, worldZ){
  if(!this._waterReader){
    if(!this._ready || !ALand.runtime.streaming || !ALand.runtime.streaming.WaterReader) return null;
    this._waterReader = new ALand.runtime.streaming.WaterReader(this);
  }
  return this._waterReader.getWaterAt(worldX, worldZ);
};

//Whether getWaterAt's null at a point means DRY (true) or "not streamed yet" (false).
ALand.runtime.director.TerrainDirector.prototype.waterKnownAt = function(worldX, worldZ){
  if(!this._waterReader){
    if(!this._ready || !ALand.runtime.streaming || !ALand.runtime.streaming.WaterReader) return false;
    this._waterReader = new ALand.runtime.streaming.WaterReader(this);
  }
  return this._waterReader.isKnownAt ? this._waterReader.isKnownAt(worldX, worldZ) : false;
};

//The LightReader over an exported bake, built lazily on first use (same shape as the water
//one). Null when the map carries no `lighting` block — i.e. nothing was ever exported.
ALand.runtime.director.TerrainDirector.prototype.getLightReader = function(){
  if(this._lightReader !== undefined) return this._lightReader;
  this._lightReader = null;
  if(!this._ready || !ALand.runtime.streaming || !ALand.runtime.streaming.LightReader) return null;
  if(!this.mapJson || !this.mapJson.lighting) return null;
  this._lightReader = new ALand.runtime.streaming.LightReader(this);
  return this._lightReader;
};

//Baked lighting at a world point: {ao, bentX, bentZ, skyVis, irrR, irrG, irrB}.
//NEVER null the way getWaterAt is — a world with no bake, or a footprint with no tile, is
//open sky and zero baked irradiance (LightReader.DEFAULT_OPEN), which is a real answer.
//Only an in-flight tile yields null, and only for the frame or two it takes to land.
ALand.runtime.director.TerrainDirector.prototype.getLightAt = function(worldX, worldZ){
  var r = this.getLightReader();
  if(!r) return ALand.runtime.streaming && ALand.runtime.streaming.LightReader
    ? ALand.runtime.streaming.LightReader.DEFAULT_OPEN : null;
  return r.getLightAt(worldX, worldZ);
};

//Adopt an exported bake if the map has one. Idempotent, safe to call on every boot: a map
//with no `lighting` block resolves false and changes nothing, so the editor (which feeds
//the live bake through setLightingBake instead) is unaffected.
//
//TWO INDEPENDENT PRODUCTS, and they must not gate each other. `reader.available` means
//"there are light TILES" (it needs both lighting.tiles and sources.light), while the sun
//self-shadow is a separate product entirely — a world can have a horizon and no tiles, or
//tiles and no horizon. Hanging the horizon off setLightingFromDisk would have silently
//dropped the shadows of every world in the first case.
//
//THE HORIZON IS NOT FETCHED, IT IS RECOMPUTED. It used to be a 55.6 MB PNG — larger than
//the height pyramid it is derived from, and re-downloaded on every load. HorizonRuntime
//rebuilds the same atlas from height tiles in a worker in ~1.5 s; `lighting.horizon` is now
//a DESCRIPTOR (resolution / azimuths / soft), not a file. This one call site is also what
//gives the EDITOR its boot-time shadow: adoptExportedLighting runs on both sides, so the
//viewport shows the same atlas a build will, before anyone presses Bake.
ALand.runtime.director.TerrainDirector.prototype.adoptExportedLighting = function(){
  if(this._adoptedExportedLighting) return Promise.resolve(false);
  var r = this.getLightReader();
  if(!r) return Promise.resolve(false);
  this._adoptedExportedLighting = true;
  var self = this;

  //TWO PASSES, INSTALLED AS THEY LAND. The sweep is seconds; a coarse quarter-resolution
  //version arrives first so the ground is not unshadowed for the whole of it, and the full
  //one replaces it in place. `onAtlas` fires for each.
  //
  //A LIVE BAKE ALWAYS WINS, same rule as setLightingFromDisk's `superseded`: in the editor
  //this fires at map load, and a user who re-bakes while the sweep is running must not have
  //the fresh atlas clobbered by the rebuilt one seconds later. ⚠ The test is "is what is
  //installed something OTHER than what I installed" — a plain `if(self._horizonAtlas)` would
  //have the coarse pass block its own replacement, freezing the preview forever.
  var HR = ALand.runtime.terrain && ALand.runtime.terrain.HorizonRuntime;
  var mine = null;
  var horizonStep = Promise.resolve(false);
  if(HR && r.cfg && r.cfg.horizon){
    //Legible in-flight state. Without it a readout taken during the sweep reports the same
    //"u_horizonOn 0" as a world whose shadow genuinely failed — and those want opposite
    //responses ("wait a moment" vs "something is broken").
    this._horizonRebuild = { state: 'running', startedAt: Date.now() };
    var install = function(atlas){
      if(!atlas) return;
      if(self._horizonAtlas && self._horizonAtlas !== mine) return;   //a live bake took over
      mine = atlas;
      self.setHorizonShadow(atlas, {soft: r.cfg.horizon.soft});
    };
    var hcfg = {};
    for(var hk in r.cfg.horizon) if(r.cfg.horizon.hasOwnProperty(hk)) hcfg[hk] = r.cfg.horizon[hk];
    hcfg.onAtlas = install;
    horizonStep = HR.build(this, hcfg).then(function(atlas){
      self._horizonRebuild = { state: atlas ? 'done' : 'failed',
                               ms: atlas ? Math.round(atlas.ms) : null };
      return !!atlas;
    }, function(e){
      self._horizonRebuild = { state: 'failed', error: String((e && e.message) || e) };
      throw e;
    });
  }

  var tileStep = r.available ? this.setLightingFromDisk(r) : Promise.resolve(false);
  return Promise.all([horizonStep, tileStep]).then(function(x){ return x[0] || x[1]; });
};

//Body impressions (ImpressionField): whoever owns the avatar hands the field in; the
//director pushes its window uniforms to every patch each tick while it lives. Null-safe
//against pre-regen shaders (no u_impressionOn uniform → nothing to write).
ALand.runtime.director.TerrainDirector.prototype.setImpressionField = function(field){
  this._impressionField = field || null;
  if(!field && ALand.runtime.ObjectMaterial && ALand.runtime.ObjectMaterial.setPrintWindows){
    ALand.runtime.ObjectMaterial.setPrintWindows(null);
  }
  if(!field){
    for(var i = 0; i < this.patches.length; i++){
      var u = this.patches[i].material && this.patches[i].material.uniforms;
      if(u && u.u_impressionOn) u.u_impressionOn.value = 0;
    }
  }
};
ALand.runtime.director.TerrainDirector.prototype._applyImpressionUniforms = function(material){
  var u = material && material.uniforms;
  if(!u || !u.u_impressionOn) return;            //pre-regen shader: no impression uniforms yet
  var f = this._impressionField;
  //the field draws its windows on the GPU (once per change, however many patches ask)
  var tex = f ? f.ensureTextures(this.sceneEl && this.sceneEl.renderer) : null;
  if(!tex || !tex.near){ u.u_impressionOn.value = 0; return; }
  u.u_impressionOrigin.value.set(f.originX, f.originZ);
  u.u_impressionExtent.value.set(f.extentM, f.extentM);
  var far = !!tex.far;
  if(far){
    u.u_impressionFarOrigin.value.set(f.farOriginX, f.farOriginZ);
    u.u_impressionFarExtent.value.set(f.farExtentM, f.farExtentM);
  }
  u.u_impressionOn.value = far ? 2 : 1;
};

//The navmesh consumer (live bake field → exported tiles → live derivation). Built
//lazily so worlds without any navmesh data pay nothing; every query on it is null-safe.
ALand.runtime.director.TerrainDirector.prototype.getNavmesh = function(){
  if(!this._navmeshRuntime){
    if(!this._ready || !ALand.runtime.director.NavmeshRuntime) return null;
    this._navmeshRuntime = new ALand.runtime.director.NavmeshRuntime(this);
  }
  return this._navmeshRuntime;
};
ALand.runtime.director.TerrainDirector.prototype.getNavmeshAt = function(x, z, profile){
  var nr = this.getNavmesh();
  return nr ? nr.getNavmeshAt(x, z, profile) : null;
};
ALand.runtime.director.TerrainDirector.prototype.getGroundAt = function(x, z, opts){
  var nr = this.getNavmesh();
  return nr ? nr.getGroundAt(x, z, opts) : null;
};
ALand.runtime.director.TerrainDirector.prototype.nearestSafePoint = function(x, z, opts){
  var nr = this.getNavmesh();
  return nr ? nr.nearestSafePoint(x, z, opts) : null;
};
//Push a body out of the placed objects around it (rocks, walls, tree trunks). opts =
//{ radius, fromY, height, stepUpM } → { x, z, hit, nx, nz, assetId, instanceId }. Null when the
//page did not load ObjectColliders or there are no objects — a controller then just keeps its
//own position.
//
//ObjectPhysics (real 3D shapes: climbable rocks, uploaded hulls) answers when the page loaded
//it and its engine is up; the FIRST call starts that download. Until then — and on pages
//without it, or for a caller with no fromY — ObjectColliders' 2D push-out answers, exactly as
//before. See both files for what collides and why.
ALand.runtime.director.TerrainDirector.prototype.resolveBody = function(x, z, opts){
  var OC = ALand.runtime.ObjectColliders, OP = ALand.runtime.ObjectPhysics;
  if(OP && OP.enabled){
    if(OP.isReady()){
      var r = OP.resolve(this._objectInstancer || null, x, z, opts);   //(route kits collide even with no placed objects)
      if(r) return r;
    } else if(this._objectInstancer || this._routeMeshGroup) OP.ready();
  }
  if(!this._objectInstancer) return null;
  return OC ? OC.resolve(this._objectInstancer, x, z, opts) : null;
};

//WHAT A RAY MEETS FIRST: the ground or a placed object. origin {x,y,z}, dir {x,y,z} (any length), maxDist in
//metres (default 150). → { x, y, z, distance, kind: 'terrain' | 'object', normal?, assetId?, instanceId? } or null
//when it meets nothing that far (the sky, or ground that has not streamed in).
//What a visitor points at: a torch, a look, a thrown thing. The ground is the smooth heightfield (getHeightAt),
//marched with steps that grow with distance and then bisected, so it is good to a few centimetres near and a
//step's width at a grazing far hill. Objects are their COLLISION shapes (ObjectPhysics), so only what collides is
//met; the first call starts that engine's download and until it is up only the ground answers.
ALand.runtime.director.TerrainDirector.prototype.raycast = function(origin, dir, maxDist){
  var o = origin, n = Math.hypot(dir.x, dir.y, dir.z);
  if(!o || !(n > 0)) return null;
  var d = { x: dir.x / n, y: dir.y / n, z: dir.z / n };
  var max = maxDist > 0 ? maxDist : 150, hit = null;
  var t0 = 0, t = 0.5;
  while(t0 < max){
    if(t > max) t = max;
    var h = this.getHeightAt(o.x + d.x * t, o.z + d.z * t, NaN);
    if(isFinite(h) && o.y + d.y * t < h){
      for(var i = 0; i < 8; i++){
        var tm = (t0 + t) / 2, hm = this.getHeightAt(o.x + d.x * tm, o.z + d.z * tm, NaN);
        if(isFinite(hm) && o.y + d.y * tm < hm) t = tm; else t0 = tm;
      }
      hit = { x: o.x + d.x * t, y: o.y + d.y * t, z: o.z + d.z * t, distance: t, kind: 'terrain' };
      break;
    }
    if(t >= max) break;
    t0 = t; t += Math.max(0.4, t * 0.06);
  }
  var OP = ALand.runtime.ObjectPhysics;
  if(OP && OP.enabled && (this._objectInstancer || this._routeMeshGroup)){
    if(!OP.isReady()) OP.ready();
    else if(OP.raycast){
      var k = OP.raycast(this._objectInstancer || null, o, d, hit ? hit.distance : max);
      if(k) hit = { x: o.x + d.x * k.distance, y: o.y + d.y * k.distance, z: o.z + d.z * k.distance, distance: k.distance,
                    kind: 'object', normal: k.normal, assetId: k.assetId, instanceId: k.instanceId };
    }
  }
  return hit;
};

//Sound (echo-engine) hook. Return the painted material COVERAGE at a world point as
//{ materialName: weight } — the read echo-engine's runtime samples for surface
//absorption + biome ("what surface is under the listener"). Weights are the raw splat
//channel values in [0,1] (NOT renormalised: echo-engine's blend() does its own weight-sum
//divide, and biomeFromMaterial picks the dominant); channels that map to no material or
//read ~0 are omitted. Returns null when the map declares no splat, or the covering tile
//isn't resident / can't be read to CPU.
//
//Mirrors getHeightAt's LOD cascade (finest resident tile outward) and bilinear sample, but
//over the 8 splat channels (splat RGBA + splat2 RGBA) folded onto material names via the
//live channel→index map. CPU bytes come from the editor's GPU-fold render target
//(readSplatBytes) or, in the shipped runtime, a one-time canvas decode of the splat bitmap.
ALand.runtime.director.TerrainDirector.prototype.getMaterialMaskAt = function(worldX, worldZ){
  if(!this._ready || !this.splatSource || !this.mapJson) return null;
  if(!this.splatIdxSource && !this._legacyIds) return null;
  var src = this.splatSource;
  var tileMath = ALand.core.tileMath;
  var mats = this.mapJson.materials || [];
  for(var lod = 0; lod <= src.maxLod; lod++){
    var tp = tileMath.worldToTile(worldX, worldZ, lod, src.tileSize);
    var id = tileMath.tileId(lod, tp.x, tp.y);
    var tile = this.splatCache.get(id);
    if(!tile || !this._ensureSplatCpu(tile)) continue;
    var tile2 = this.splat2Source ? this.splat2Cache.get(id) : null;
    if(tile2 && !this._ensureSplatCpu(tile2)) tile2 = null;
    //Index halves: per-texel when the map has them, else the constant legacy ids.
    var idxT = null, idxT2 = null;
    if(this.splatIdxSource){
      idxT = this.splatIdxCache.get(id);
      if(!idxT || !this._ensureSplatCpu(idxT)) continue;   //ids are not optional
      idxT2 = this.splatIdx2Source ? this.splatIdx2Cache.get(id) : null;
      if(idxT2 && !this._ensureSplatCpu(idxT2)) idxT2 = null;
    }

    var b = tileMath.tileBounds(tp.x, tp.y, lod, src.tileSize);
    var W = tile.width, H = tile.height;
    var fx = (worldX - b.minX) / (b.maxX - b.minX) * (W - 1);
    var fy = (worldZ - b.minZ) / (b.maxZ - b.minZ) * (H - 1);
    if(fx < 0) fx = 0; else if(fx > W - 1) fx = W - 1;
    if(fy < 0) fy = 0; else if(fy > H - 1) fy = H - 1;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < W - 1 ? x0 + 1 : x0;
    var y1 = y0 < H - 1 ? y0 + 1 : y0;
    var tx = fx - x0, ty = fy - y0;
    var corners = [[y0 * W + x0, (1 - tx) * (1 - ty)], [y0 * W + x1, tx * (1 - ty)],
                   [y1 * W + x0, (1 - tx) * ty],       [y1 * W + x1, tx * ty]];

    //The shader reconstructs bilinear by merging the 2x2 neighbourhood BY MATERIAL ID,
    //because a lerped id is an unrelated material. Here the accumulator is keyed by
    //material NAME, so the same merge falls out for free — every corner's every slot just
    //adds into its material's bucket. Ids may differ corner to corner; that IS the point.
    //Weights accumulate as raw BYTES and are scaled by 1/255 once at the end: dividing
    //per corner instead loses the exact 1.0 a fully-covered texel should report.
    var acc = null, legacy = this._legacyIds;
    for(var k = 0; k < 4; k++){
      var texel = corners[k][0], cw = corners[k][1];
      if(cw <= 0) continue;
      for(var c = 0; c < 8; c++){
        var wData = (c < 4) ? tile.data : (tile2 ? tile2.data : null);
        if(!wData) continue;
        var wgt = wData[texel * 4 + (c & 3)] * cw;
        if(wgt <= 0) continue;
        var mid;
        if(legacy){
          mid = legacy[c];
        } else {
          var iData = (c < 4) ? idxT.data : (idxT2 ? idxT2.data : null);
          if(!iData) continue;
          mid = iData[texel * 4 + (c & 3)];
        }
        if(mid === 255 || mid >= mats.length) continue;   //empty / deleted slot
        var m = mats[mid];
        if(!m || typeof m.name !== 'string') continue;
        if(!acc) acc = {};
        acc[m.name] = (acc[m.name] || 0) + wgt;
      }
    }
    //Drop sub-byte dust only after merging: eight slots each under 1/255 can still add up
    //to a material that genuinely covers this point.
    var out = null;
    if(acc){
      for(var name in acc){
        var v = acc[name] / 255;
        if(v < 0.004) continue;   //< 1/255: below splat-byte resolution, treat as absent
        if(!out) out = {};
        out[name] = v;
      }
    }
    return out;
  }
  return null;
};

//--- THE DRAWN SURFACE: the heightfield plus the materials' own relief ---------------------------
//getHeightAt answers the smooth heightfield, which is what physics, the navmesh and every raycast
//stand on. What is DRAWN near the camera is more than that: terrain.vert adds each painted material's
//height map as vertex displacement, zero-mean (sample − 0.5) × relief depth × splat weight, so stone
//tops rise above the heightfield and the mortar between them sinks below it, by up to half the relief
//depth. A body planted on getHeightAt therefore floats over the dips and sinks into the bumps, and by
//a different amount on every material (David, 2026-11-02: feet hovering on the start area's paving).
//
//getDisplacementAt(x, z) is that relief, in metres, as the vertex stage draws it NOW: the same splat
//weights (getMaterialMaskAt's merge, normalised as resolveSplat does), the same per-material tiling and
//depth (the library's param row), the same hex stochastic tiling and integer cell hash (exact), and the
//same band-limiting: the mip whose texel pitch matches the vertex spacing of
//the CDLOD node the camera puts there (lodForDistance over lodBands, from the camera the director last
//saw), gated by _displacementForLod. Not mirrored: the morph blend inside a node's morph band (a
//factor of at most 2 in spacing, so at most one mip finer than drawn) and the water flatten band
//(alandWaterDispKeep, within u_waterDispFlattenBandM of water). 0 where nothing displaces.
//getDrawnHeightAt(x, z, miss) = getHeightAt + getDisplacementAt: where the eye sees the ground. Feet
//should plant there; bodies and physics keep the smooth heightfield.
var _ALAND_HEX_SCALE = 3.4641016;   //2*sqrt(3), terrain.vert HEX_GRID_SCALE
function _alHexHash(px, py, out){
  //terrain.vert's integer hexHash22, bit for bit: uint32 wrap-around (Math.imul, >>> 0) is what GLSL's uint does
  var x = (px | 0) >>> 0, y = (py | 0) >>> 0;
  x = (Math.imul(x, 1664525) + 1013904223) >>> 0; y = (Math.imul(y, 1664525) + 1013904223) >>> 0;
  x = (x + Math.imul(y, 1664525)) >>> 0; y = (y + Math.imul(x, 1664525)) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0; y = (y ^ (y >>> 16)) >>> 0;
  x = (x + Math.imul(y, 1664525)) >>> 0; y = (y + Math.imul(x, 1664525)) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0; y = (y ^ (y >>> 16)) >>> 0;
  out[0] = (x >>> 8) / 16777216; out[1] = (y >>> 8) / 16777216;
  return out;
}
//The height array's R channel as a float mip pyramid per layer, box-filtered 2x2 the way
//gl.generateMipmap builds the GPU's. Built lazily per layer, dropped when the library's bytes change.
ALand.runtime.director.TerrainDirector.prototype._heightMips = function(layer){
  var lib = this.materialLibrary, data = lib && lib._heightData;
  if(!data || !(lib._w > 0) || !(lib._h > 0)) return null;
  var c = this._dispMipCache;
  if(!c || c.data !== data || c.w !== lib._w || c.h !== lib._h || c.st !== lib._heightStride){ c = this._dispMipCache = { data: data, w: lib._w, h: lib._h, st: lib._heightStride, layers: {} }; }
  if(c.layers[layer]) return c.layers[layer];
  //Bytes per texel of the array: 1 when the height array is R8 (no material glows), 4 when it is
  //RGBA8 (emissive colour in G/B/A). Either way .r is the same byte the GPU samples.
  var st = lib._heightStride || 4;
  var w = lib._w, h = lib._h, off = layer * w * h * st;
  if(off + w * h * st > data.length) return null;
  var l0 = new Float32Array(w * h);
  for(var i = 0; i < w * h; i++) l0[i] = data[off + i * st] / 255;
  var levels = [{ d: l0, w: w, h: h }];
  while(w > 1 || h > 1){
    var nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1), prev = levels[levels.length - 1].d, nd = new Float32Array(nw * nh);
    for(var y = 0; y < nh; y++){
      for(var x = 0; x < nw; x++){
        var x0 = Math.min(w - 1, x * 2), x1 = Math.min(w - 1, x * 2 + 1), y0 = Math.min(h - 1, y * 2), y1 = Math.min(h - 1, y * 2 + 1);
        nd[y * nw + x] = (prev[y0 * w + x0] + prev[y0 * w + x1] + prev[y1 * w + x0] + prev[y1 * w + x1]) * 0.25;
      }
    }
    levels.push({ d: nd, w: nw, h: nh });
    w = nw; h = nh;
  }
  return (c.layers[layer] = levels);
};
//textureLod(u_heightArray, vec3(u, v, layer), mip): trilinear, repeat-wrapped
function _alSampleMip(levels, u, v, mip){
  var m = Math.max(0, Math.min(levels.length - 1, mip)), m0 = Math.floor(m), m1 = Math.min(levels.length - 1, m0 + 1), t = m - m0;
  var a = _alBilinearRepeat(levels[m0], u, v);
  return t > 0 && m1 !== m0 ? a + (_alBilinearRepeat(levels[m1], u, v) - a) * t : a;
}
function _alBilinearRepeat(L, u, v){
  var fx = u * L.w - 0.5, fy = v * L.h - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  var w = L.w, h = L.h, d = L.d;
  var xa = ((x0 % w) + w) % w, xb = (((x0 + 1) % w) + w) % w, ya = ((y0 % h) + h) % h, yb = (((y0 + 1) % h) + h) % h;
  var top = d[ya * w + xa] + (d[ya * w + xb] - d[ya * w + xa]) * tx;
  var bot = d[yb * w + xa] + (d[yb * w + xb] - d[yb * w + xa]) * tx;
  return top + (bot - top) * ty;
}
//sampleHexHeight: three taps at per-hex-cell random offsets, weights cubed and renormalised
var _alHexTmp = [0, 0];
function _alSampleHex(levels, u, v, mip){
  var sx = u * _ALAND_HEX_SCALE, sy = v * _ALAND_HEX_SCALE;
  //skew = mat2(1, 0, -0.5773502692, 1.1547005384) column-major: x' = x - 0.577 y, y' = 1.1547 y
  var kx = sx - 0.5773502692 * sy, ky = 1.1547005384 * sy;
  var bx = Math.floor(kx), by = Math.floor(ky), tx = kx - bx, ty = ky - by, tz = 1 - tx - ty;
  var w1, w2, w3, v1x, v1y, v2x, v2y, v3x, v3y;
  if(tz > 0){ w1 = tz; w2 = ty; w3 = tx; v1x = bx; v1y = by; v2x = bx; v2y = by + 1; v3x = bx + 1; v3y = by; }
  else{ w1 = -tz; w2 = 1 - ty; w3 = 1 - tx; v1x = bx + 1; v1y = by + 1; v2x = bx + 1; v2y = by; v3x = bx; v3y = by + 1; }
  var hh = _alHexHash(v1x, v1y, _alHexTmp), s1 = _alSampleMip(levels, u + hh[0], v + hh[1], mip);
  hh = _alHexHash(v2x, v2y, _alHexTmp); var s2 = _alSampleMip(levels, u + hh[0], v + hh[1], mip);
  hh = _alHexHash(v3x, v3y, _alHexTmp); var s3 = _alSampleMip(levels, u + hh[0], v + hh[1], mip);
  w1 = w1 * w1 * w1; w2 = w2 * w2 * w2; w3 = w3 * w3 * w3;
  var ws = w1 + w2 + w3;
  return ws > 0 ? (s1 * w1 + s2 * w2 + s3 * w3) / ws : s1;
}
//For tests (tests/test-drawn-surface): the CPU twin of terrain.vert's sampleHexHeight over a mip pyramid.
ALand.runtime.director.TerrainDirector._sampleHexHeight = _alSampleHex;
//...and of its plain branch (stochastic tiling off): one trilinear tap, no offsets.
ALand.runtime.director.TerrainDirector._samplePlainHeight = _alSampleMip;
ALand.runtime.director.TerrainDirector.prototype.getDisplacementAt = function(worldX, worldZ){
  if(!this._ready || !this.heightSource) return 0;
  var lib = this.materialLibrary;
  if(!lib || !lib.materials || !lib.dispScale || !lib.tiling) return 0;
  //The CDLOD node the camera puts here, and its displacement gate (terrain.vert: dispScale).
  var cam = this._lastCamPos, tileMath = ALand.core.tileMath, tileSize = this.heightSource.tileSize;
  var dXZ = cam ? Math.hypot(cam.x - worldX, cam.z - worldZ) : 0;
  var dy = cam ? Math.max(0, cam.y - this._reliefTop()) : 0;
  var lod = this.minLod + tileMath.lodForDistance(Math.sqrt(dXZ * dXZ + dy * dy), this.lodBands);
  if(lod > this.heightSource.maxLod) lod = this.heightSource.maxLod;
  var gate = this._displacementForLod(lod, tileSize);
  if(!(gate > 0)) return 0;
  var mask = this.getMaterialMaskAt(worldX, worldZ);
  if(!mask) return 0;
  var sum = 0, name;
  for(name in mask) sum += mask[name];
  if(!(sum > 0.001)) return 0;
  var spacing = tileSize * tileMath.lodScale(lod) / ALand.runtime.PATCH_RESOLUTION;
  var disp = 0;
  for(var i = 0; i < lib.materials.length; i++){
    var m = lib.materials[i], wgt = m && mask[m.name];
    if(!(wgt > 0.001) || !(lib.dispScale[i] > 0) || (lib.hasHeight && !lib.hasHeight[i])) continue;
    var levels = this._heightMips(i);
    if(!levels) continue;
    var inv = lib.tiling[i] > 0 ? 1 / lib.tiling[i] : 1 / 16;     //the param row's r (UV per metre)
    var mip = Math.log2(Math.max(spacing * inv * levels[0].w, 1));
    //terrain.vert sampleHexHeight: a material with stochastic tiling off takes one plain tap.
    var hv = ALand.runtime.MaterialLibrary.stochasticOf(m) ? _alSampleHex(levels, worldX * inv, worldZ * inv, mip)
           : _alSampleMip(levels, worldX * inv, worldZ * inv, mip);
    disp += (hv - 0.5) * (wgt / sum) * lib.dispScale[i];
  }
  //…and none under a kit road's pieces (terrain.vert alandRoadDispKeep, the same field's bytes).
  var RMBd = ALand.runtime.RouteMeshBuilder;
  var roadKeep = (RMBd && RMBd.reliefWeightAt) ? 1 - RMBd.reliefWeightAt(this, worldX, worldZ) : 1;
  return disp * gate * roadKeep;
};
ALand.runtime.director.TerrainDirector.prototype.getDrawnHeightAt = function(worldX, worldZ, miss){
  var h = this.getHeightAt(worldX, worldZ, NaN);
  if(!isFinite(h)) return miss === undefined ? 0 : miss;
  return h + this.getDisplacementAt(worldX, worldZ);
};

//Ensure a splat tile has CPU-readable RGBA bytes in tile.data. Two producers:
//  • editor GPU fold — the splat lives in a render target (tile._splatRT); readSplatBytes
//    pulls it back (the same idiom exportSplatTilePng uses; tile.data is cleared on re-fold).
//  • shipped runtime — the splat is a decoded bitmap texture (data === null forever);
//    decode it to bytes ONCE via a throwaway canvas and cache on tile.data.
//Returns true if tile.data is populated. Node/headless (no document) with no _splatRT and
//no prior data → false (callers just skip the tile). Tests populate tile.data directly.
//CPU bytes for a splat tile. Two producers: the editor's GPU fold readback (authoritative —
//it carries this session's unsaved painting), or, in the shipped runtime, the PNG re-decoded
//by hand.
//
//⚠⚠ THIS USED TO ROUND-TRIP THROUGH A <canvas>, AND THAT DESTROYED THE ENTIRE SPLAT.
//SplatmapDecoder's header says in capitals that a canvas must never touch these tiles: the
//canvas spec stores pixels premultiplied, so RGB is multiplied by A/255 on the way in and
//divided back on the way out, and any texel with A = 0 comes back as pure black with nothing
//raised anywhere. Measured on greenfield: EVERY texel of every `splat` tile has alpha 0 and
//non-zero RGB, so the canvas path returned an all-zero mask for 100% of the world. It did not
//error, it did not warn — getMaterialMaskAt simply answered "no material here" everywhere,
//and every consumer degraded politely to its default. That is echo's biome, the surface
//absorption at the listener, `getMovementAt`'s friction and foley tag, and every wind ground
//voice, all quietly wrong in any shipped build. Only the editor was ever right, because only
//the editor has the GPU readback.
//
//THE FIX IS ASYNCHRONOUS, and it has to be: the correct decoder (PngDecode) is Promise-based,
//and there is no synchronous way to get unpremultiplied bytes out of an ImageBitmap in a
//browser. So this answers false while the bytes are in flight and true once they land — the
//same "warms in a frame or two" contract WaterReader already documents, and the same contract
//getMaterialMaskAt's own header already promised callers ("or the covering tile isn't
//resident / can't be read to CPU"). The re-fetch hits the HTTP cache; the PNG was downloaded
//seconds ago.
ALand.runtime.director.TerrainDirector.prototype._ensureSplatCpu = function(tile){
  if(!tile) return false;
  if(!tile.data && this._splatGPU && tile._splatRT) this._splatGPU.readSplatBytes(tile);
  if(tile.data) return true;
  //One fetch per tile, ever. `_splatCpuPending` is the guard AND the negative cache: a tile
  //whose decode failed must not be re-fetched every time somebody asks for a material, which
  //at a per-frame caller is a request storm against a URL that is not going to start working.
  if(tile._splatCpuPending || tile._splatCpuFailed || !tile.url) return false;
  tile._splatCpuPending = true;
  var dec = ALand.runtime.streaming && ALand.runtime.streaming.decodePngRGBA;
  if(!dec){ tile._splatCpuFailed = true; return false; }
  fetch(tile.url)
    .then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
    .then(function(buf){ return dec(new Uint8Array(buf)); })
    .then(function(img){
      tile.data = img.data;
      if(!tile.width) tile.width = img.w;
      if(!tile.height) tile.height = img.h;
      tile._splatCpuPending = false;
    })['catch'](function(err){
      tile._splatCpuFailed = true;
      tile._splatCpuPending = false;
      console.warn('[a-land] splat CPU decode failed for ' + tile.url + ':', err && err.message);
    });
  return false;
};

//Editor (Phase E). Brush strokes route through the BrushEngine + a Field adapter
//(see runtime/tools/). The director just owns a lazily-built engine singleton and
//forwards strokes; all footprint/falloff/snapshot/undo logic lives in the engine,
//and the per-tool behaviour lives in one-file kernels under runtime/tools/.
ALand.runtime.director.TerrainDirector.prototype.getBrushEngine = function(){
  if(!this._brushEngine) this._brushEngine = new ALand.runtime.tools.BrushEngine(this);
  return this._brushEngine;
};

//Apply one stroke. opts = { tool, field, worldX, worldZ, radius, strength,
//invert, params } — see BrushEngine.applyStroke. Returns the composite command
//(for the editor's history) or null. strength is NORMALIZED [0,1].
ALand.runtime.director.TerrainDirector.prototype.paintStroke = function(opts){
  if(!this._ready) return null;
  return this.getBrushEngine().applyStroke(opts);
};

//Editor (Phase E) streaming-coherence. Re-apply every journal edit that overlaps
//`tile` onto its decoded data + texture. Called by the height streamer the moment
//a tile lands in the cache (fresh stream OR re-stream after eviction), so an edit
//painted earlier is never lost when a finer/coarser LOD tile arrives pristine from
//disk.
//
//LOD 0 maps 1:1. Coarser tiles take the BOX-FILTERED deltas via
//tileMath.boxFilterDeltasToTile — the same derivation the live brush loop uses, so
//a re-streamed tile is byte-identical to its live-painted twin at every lod (no
//seams against neighbours that didn't re-stream), and the coarse relief stays
//band-limited (raw decimation of sharp deltas aliased at texel scale; the CDLOD
//morph sliding vertices across aliased data flickered). Filter linearity makes
//whole-journal-at-once here equal per-stroke accumulation there. Sub-tile
//(negative-LOD) nodes share their LOD-0 tile's texture and so are covered
//automatically once that LOD-0 tile carries the edit.
ALand.runtime.director.TerrainDirector.prototype._applyHeightJournalToTile = function(tile){
  if(!tile || this._heightJournal.size === 0) return;
  var HJ = ALand.core.heightJournal, tileMath = ALand.core.tileMath;
  var S = this.heightSource.tileSize;
  //filterToTile rejects sources that can't reach this tile by their extents, so the whole
  //journal can be handed over: it's one entry per touched LOD-0 tile, not per texel.
  var res = HJ.filterToTile(HJ.index(HJ.journalSources(this._heightJournal, S)), tile.lod, tile.x, tile.y, tile.width);
  if(!res) return;
  //Editor compositor invariant: every path that mutates tile data fires _onTilePreEdit
  //BEFORE its first write — live brush, selection transform, bake replay, and this
  //journal stream-in — so a tile with no _compBase snapshot is genuinely pristine and
  //the compositor's base fallback can never read session edits as "base" (which would
  //double-apply the layer on the next fold).
  if(this._onTilePreEdit) this._onTilePreEdit(tileMath.tileId(tile.lod, tile.x, tile.y), tile.lod, tile);
  var W = tile.width, data = tile.data, sums = res.sums, denom = res.denom;
  for(var py = res.y0; py <= res.y1; py++){
    for(var px = res.x0, i = py * W + res.x0; px <= res.x1; px++, i++){
      var sm = sums[i];
      if(sm === 0) continue;
      //Add the edit on top of the tile's real (streamed) base height, then clamp.
      var nv = data[i] + sm / denom;
      data[i] = nv < 0 ? 0 : (nv > 1 ? 1 : nv);
    }
  }
  HJ.release(res);
  ALand.runtime.streaming.tileTouched(tile);
};

//Editor (Phase E) journal mutation. Accumulate a height DELTA into one LOD-0 texel (so
//overlapping strokes stack, and undo can subtract its own contribution). See
//ALand.core.heightJournal for the storage (dense per tile, copy-on-write).
ALand.runtime.director.TerrainDirector.prototype.addHeightJournalDelta = function(lod0TileId, x, y, texel, w, h, delta){
  ALand.core.heightJournal.add(this._heightJournal, lod0TileId, x, y, texel, w, h, delta);
};
//Bulk form for strokes: r = { id, x, y, S, px0, py0, w, h, deltas }, sign ±1.
ALand.runtime.director.TerrainDirector.prototype.addHeightJournalRegion = function(r, sign){
  ALand.core.heightJournal.addRegion(this._heightJournal, r, sign);
};

//The COARSE height pyramid the editor keeps resident for good: every tile at lods
//heightPinLod..maxLod, where heightPinLod is the finest lod at which that whole set is still
//<= PIN_BUDGET tiles (lod 2 and up on a 4 km world: 21 tiles, ~5 MB). Brush filters painted
//from afar freeze a snapshot lod (BrushEngine.chooseSnapLod); at or above heightPinLod that
//surface is ALWAYS resident — live, in every replay worker (which ships the resident set),
//and after any camera move — so such a stroke reproduces exactly and a later tile arrival
//can't invalidate it (TerrainCompositor.opResidencyIndependent). Pinned, then enqueued.
ALand.runtime.director.TerrainDirector.PIN_BUDGET = 32;
ALand.runtime.director.TerrainDirector.prototype.pinCoarseHeight = function(){
  var src = this.heightSource;
  if(!src || this._heightPinned) return this.heightPinLod;
  var tm = ALand.core.tileMath, S = src.tileSize;
  var size = (this.mapJson && this.mapJson.bounds && this.mapJson.bounds.size) || [S, S];
  var budget = ALand.runtime.director.TerrainDirector.PIN_BUDGET, total = 0, L, lods = [];
  for(L = src.maxLod; L >= 0; L--){
    var lws = S * (1 << L), n = Math.ceil(size[0] / lws) * Math.ceil(size[1] / lws);
    if(total + n > budget) break;
    total += n; lods.push(L);
  }
  this.heightPinLod = lods.length ? lods[lods.length - 1] : src.maxLod + 1;
  var ids = [], reqs = [];
  for(var k = 0; k < lods.length; k++){
    L = lods[k];
    var w = S * (1 << L), nx = Math.ceil(size[0] / w), ny = Math.ceil(size[1] / w);
    for(var ty = 0; ty < ny; ty++) for(var tx = 0; tx < nx; tx++){ ids.push(tm.tileId(L, tx, ty)); reqs.push([L, tx, ty]); }
  }
  this.heightCache.pin(ids);
  for(var r = 0; r < reqs.length; r++){
    var q = reqs[r], id = ids[r];
    if(!this.heightCache.has(id)) this.heightStreamer.enqueue(id, this._urlForTile('height', q[0], q[1], q[2]), 1e6, q[0], q[1], q[2]);
  }
  this._heightPinned = true;
  return this.heightPinLod;
};

//Editor (Phase E). Return the list of tileIds (LOD 0 only) modified by brush
//strokes since last clearModifiedHeightTiles().
ALand.runtime.director.TerrainDirector.prototype.getModifiedHeightTileIds = function(){
  return Array.from(this._modifiedHeightTiles);
};

ALand.runtime.director.TerrainDirector.prototype.clearModifiedHeightTiles = function(){
  this._modifiedHeightTiles.clear();
};

//Editor (Phase E). Serialise an in-memory height tile back to a 24-bit RGB-packed
//PNG Blob — the exact inverse of HeightmapDecoder's decode, so a saved tile reloads
//bit-identically. The decoder reads V = R*65536 + G*256 + B, height = V/16777215;
//here we pack V = round(h * 16777215) big-endian across R(hi) G(mid) B(lo), A=255.
//Throws if the tile isn't cached. Returns a Promise<Blob>.
ALand.runtime.director.TerrainDirector.prototype.exportHeightTilePng = function(tileId){
  var tile = this.heightCache.get(tileId);
  if(!tile) return Promise.reject(new Error('a-land: tile ' + tileId + ' not cached'));
  return this.encodeHeightTilePng(tile);
};

//Encode ANY height tile object ({data, width, height}) — cached or a transient
//compose (the bake exporter's non-resident ancestor tiles) — to the same PNG.
ALand.runtime.director.TerrainDirector.prototype.encodeHeightTilePng = function(tile){
  var w = tile.width, h = tile.height;
  var canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  var ctx = canvas.getContext('2d');
  var img = ctx.createImageData(w, h);
  var src = tile.data, dst = img.data;
  for(var i = 0, j = 0; i < src.length; i++, j += 4){
    var hv = src[i];
    if(hv < 0) hv = 0; else if(hv > 1) hv = 1;
    var V = Math.round(hv * 16777215);
    dst[j]     = (V >> 16) & 255;   //R = high byte
    dst[j + 1] = (V >> 8)  & 255;   //G = mid byte
    dst[j + 2] =  V        & 255;   //B = low byte
    dst[j + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return new Promise(function(resolve, reject){
    canvas.toBlob(function(blob){
      if(blob) resolve(blob);
      else reject(new Error('a-land: canvas.toBlob returned null'));
    }, 'image/png');
  });
};

//Tier-3 GPU compositor. Lazily build a SplatGPU once the scene's WebGL renderer exists
//(editor only — the runtime never folds). Failure (no renderer / WebGL2 features) leaves
//_splatGPU null so the TextureCompositor falls back to its CPU fold. Idempotent.
ALand.runtime.director.TerrainDirector.prototype._ensureSplatGPU = function(){
  if(this._splatGPU || this._splatGPUFailed) return this._splatGPU;
  var renderer = this.sceneEl && this.sceneEl.renderer;
  if(!renderer || !ALand.runtime.layers || !ALand.runtime.layers.SplatGPU) return null;
  try {
    this._splatGPU = new ALand.runtime.layers.SplatGPU(renderer);
  } catch(e){
    this._splatGPUFailed = true;
    console.warn('[a-land] SplatGPU unavailable — CPU splat fold fallback:', e);
  }
  return this._splatGPU;
};

//Editor (Phase E). Hand out an in-memory splat tile's raw RGBA bytes for the exporter.
//
//BYTES, NOT A PNG, and that is the whole point. This used to encode here via
//createImageData → putImageData → toBlob, which cannot carry this format: a splat texel's
//alpha is the fourth material WEIGHT, not opacity, and a 2D canvas keeps a PREMULTIPLIED
//backing store. Every texel whose alpha weight was 0 came back (0,0,0,0) and small alphas
//came back badly quantised — measured, [128,64,32,5] round-tripped to [153,102,51,5]. A real
//greenfield tile had 65475 of its 65536 texels flattened to zero, so a world painted over
//days exported untextured and the shader drew its flat fallback colour.
//
//(The height exporter above survives the same round trip only because it pins alpha to 255.)
//
//save.js encodes these bytes with _encodePngRGBA — the DOM-free writer the water, navmesh and
//light tiles have always used, for exactly this reason. Under the GPU fold the splat lives in
//a render target, so readSplatBytes pulls it back to tile.data first.
ALand.runtime.director.TerrainDirector.prototype.splatHalfBytes = function(which, tileId){
  var cache = this._splatCacheFor(which);
  if(!cache) throw new Error('a-land: unknown splat half "' + which + '"');
  var tile = cache.get(tileId);
  if(!tile) throw new Error('a-land: ' + which + ' tile ' + tileId + ' not cached');
  if(!tile.data && this._splatGPU && tile._splatRT) this._splatGPU.readSplatBytes(tile);
  if(!tile.data) throw new Error('a-land: ' + which + ' tile ' + tileId + ' has no CPU data');
  return { data: tile.data, width: tile.width, height: tile.height };
};

ALand.runtime.director.TerrainDirector.prototype._splatCacheFor = function(which){
  if(which === 'splat')      return this.splatCache;
  if(which === 'splat2')     return this.splat2Cache;
  if(which === 'splatIdx')   return this.splatIdxCache;
  if(which === 'splatIdx2')  return this.splatIdx2Cache;
  return null;
};


//Editor (Phase E). Splat modified-tile tracking, mirroring the height set. The
//set is created lazily by SplatField.markModified / TextureCompositor on first edit.
ALand.runtime.director.TerrainDirector.prototype.getModifiedSplatTileIds = function(){
  return this._modifiedSplatTiles ? Array.from(this._modifiedSplatTiles) : [];
};
ALand.runtime.director.TerrainDirector.prototype.clearModifiedSplatTiles = function(){
  if(this._modifiedSplatTiles) this._modifiedSplatTiles.clear();
};

//Second weight half (slots 4..7). Same shape, fed by TextureCompositor when a layer
//stack uses more than four materials at some texel.
ALand.runtime.director.TerrainDirector.prototype.getModifiedSplat2TileIds = function(){
  return this._modifiedSplat2Tiles ? Array.from(this._modifiedSplat2Tiles) : [];
};
ALand.runtime.director.TerrainDirector.prototype.clearModifiedSplat2Tiles = function(){
  if(this._modifiedSplat2Tiles) this._modifiedSplat2Tiles.clear();
};

//Index halves. The fold writes ids and weights in one pass, so the compositor marks all
//four halves modified together and save writes all four — a project whose weights moved
//but whose ids didn't would repaint itself on the next load.
ALand.runtime.director.TerrainDirector.prototype.getModifiedSplatIdxTileIds = function(){
  return this._modifiedSplatIdxTiles ? Array.from(this._modifiedSplatIdxTiles) : [];
};
ALand.runtime.director.TerrainDirector.prototype.clearModifiedSplatIdxTiles = function(){
  if(this._modifiedSplatIdxTiles) this._modifiedSplatIdxTiles.clear();
};
ALand.runtime.director.TerrainDirector.prototype.getModifiedSplatIdx2TileIds = function(){
  return this._modifiedSplatIdx2Tiles ? Array.from(this._modifiedSplatIdx2Tiles) : [];
};
ALand.runtime.director.TerrainDirector.prototype.clearModifiedSplatIdx2Tiles = function(){
  if(this._modifiedSplatIdx2Tiles) this._modifiedSplatIdx2Tiles.clear();
};

//RE-RESOLVE EVERY LIVE PATCH'S LAYERS. The backstop for the one thing a layer index cannot
//do that a texture reference could: notice that what it points at has been replaced.
//
//A texture reference kept working through an eviction — dispose() frees the GPU object and
//three re-uploads from image.data on the next bind, so the patch carried on drawing the
//right ground. A layer is handed to the NEXT tile, so a stale index draws that tile's ground
//instead: the world chops into squares with hard jumps at patch edges.
//
//_reconcile now touches every bound tile so the LRU should not pick them at all. This runs on
//top of that, keyed off the caches' own residency `version`, so correctness does not depend
//on the eviction policy staying polite — and it costs nothing on a frame where nothing moved.
ALand.runtime.director.TerrainDirector.prototype._refreshTileLayers = function(){
  if(!this._tileArrays) return;
  var v = (this.heightCache.version || 0) + (this.splatCache.version || 0)
        + (this.splat2Cache.version || 0) + (this.splatIdxCache.version || 0)
        + (this.splatIdx2Cache.version || 0);
  if(v === this._tileLayerVersion) return;
  this._tileLayerVersion = v;

  for(var i = 0; i < this.patches.length; i++){
    var p = this.patches[i];
    if(p._splatTileId == null) continue;
    var own = this.heightCache.get(p._splatTileId);
    if(!own || !(own.layer >= 0)) continue;   //not resident: leave the last good binding
    var par = (p._parentSplatTileId != null) ? this.heightCache.get(p._parentSplatTileId) : null;
    var gnd = (p._grandTileId != null) ? this.heightCache.get(p._grandTileId) : null;
    p.refreshHeightLayers(own.layer,
                          (par && par.layer >= 0) ? par.layer : -1,
                          (gnd && gnd.layer >= 0) ? gnd.layer : -1);
  }
  //The splat halves have carried their own version of this since the editor's fold landed.
  this.refreshSplatBindings();
};

//Editor (Phase E). Re-bind the splat uniforms on every live patch from the current
//cached splat tiles. The TextureCompositor calls this after re-authoring tiles: a
//stationary patch is never re-setTile'd, so it would otherwise keep pointing at the
//pre-compose (and now disposed) splat texture and render the shader's no-splat fallback.
//Index halves ride along — the fold rewrites ids and weights together, so re-binding one
//without the other would pair fresh weights with stale materials.
ALand.runtime.director.TerrainDirector.prototype.refreshSplatBindings = function(){
  if(!this.splatSource) return;
  for(var i = 0; i < this.patches.length; i++){
    var p = this.patches[i];
    if(p._splatTileId == null) continue;
    var splat = this.splatCache.get(p._splatTileId);
    var splat2 = this.splat2Source ? this.splat2Cache.get(p._splatTileId) : null;
    var idx = this._idxLayersFor(p._splatTileId);
    var hasParent = p._parentSplatTileId != null;
    var pSplat = hasParent ? this.splatCache.get(p._parentSplatTileId) : null;
    var pSplat2 = (this.splat2Source && hasParent) ? this.splat2Cache.get(p._parentSplatTileId) : null;
    var pIdx = hasParent ? this._idxLayersFor(p._parentSplatTileId) : {idx: -1, idx2: -1};
    //⚠ A RE-FOLD IN PLACE NO LONGER NEEDS THIS AT ALL: the tile keeps its layer, so a patch
    //holding that integer is already looking at the new pixels. What this still covers is a
    //tile that was NOT resident when the patch was assigned and has arrived since -- the
    //layer genuinely changes there.
    p.refreshSplat({
      splat:  (splat  && splat.layer  >= 0) ? splat.layer  : -1,
      splat2: (splat2 && splat2.layer >= 0) ? splat2.layer : -1,
      idx: idx.idx, idx2: idx.idx2,
      parentSplat:  (pSplat  && pSplat.layer  >= 0) ? pSplat.layer  : -1,
      parentSplat2: (pSplat2 && pSplat2.layer >= 0) ? pSplat2.layer : -1,
      parentIdx: pIdx.idx, parentIdx2: pIdx.idx2
    });
  }
};

//Editor helper. Call after MaterialLibrary.addMaterial() rebuilds the DataArrayTextures:
//re-bind the (new) array uniforms + parameter table on every live patch, then re-fold the
//texture stack so the new material shows up in the per-texel ids (onMaterialsReady picks it
//up by name via lib.getIndex).
ALand.runtime.director.TerrainDirector.prototype.refreshMaterials = function(){
  if(!this.materialLibrary || !this.materialLibrary.ready) return;
  for(var i = 0; i < this.patches.length; i++){
    this.patches[i].setMaterials(this.materialLibrary);
  }
  this._materialsReady = true;
  //Adding a 64 m cliff material to a world of 2 m ground materials moves the median tiling,
  //and the derived fades are a function of it — so they follow the material set.
  this._refreshFades();
  if(this.onMaterialsReady) this.onMaterialsReady();
};

//Editor helper. Resolve an integer tileId to {lod, x, y} by walking the
//heightCache (a tileId already encodes those, but the encoder lives in
//ALand.core.tileMath and we want a stable decoder here for save paths).
ALand.runtime.director.TerrainDirector.prototype.getTileCoords = function(tileId){
  var tile = this.heightCache.get(tileId);
  if(!tile) return null;
  return {lod: tile.lod, x: tile.x, y: tile.y};
};
