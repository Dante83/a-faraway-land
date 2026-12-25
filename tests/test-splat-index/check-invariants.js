//check-invariants — structural guards over the GLSL and the JS that must agree with it.
//
//These are the failure modes that produce no error and no obvious artifact, just quietly
//wrong terrain: a SLOTS count that drifted in one of the five places it is written, an
//index sampler that someone "fixed" back to filtered sampling, an implicit-LOD fetch inside
//the non-uniform morph branch. None of them can be caught by running the shader headless,
//so they are caught by reading it.

const C = require('./common.js');
const {ok} = C;

const frag = C.readGlsl('terrain.frag');
const vert = C.readGlsl('terrain.vert');
const splatGpu = C.readSrc('src/js/runtime/layers/SplatGPU.js');
const compositor = C.readSrc('src/js/runtime/layers/TextureCompositor.js');
const mipgen = C.readSrc('src/js/core/mip-generator.js');

//--- 1: SLOTS is the same number everywhere -------------------------------------
{
  const found = {
    'terrain.frag SPLAT_SLOTS':   /#define\s+SPLAT_SLOTS\s+(\d+)/.exec(frag),
    'terrain.vert SPLAT_SLOTS':   /#define\s+SPLAT_SLOTS\s+(\d+)/.exec(vert),
    'SplatGPU GLSL SLOTS':        /'#define SLOTS (\d+)'/.exec(splatGpu),
    'TextureCompositor SLOTS':    /var SLOTS\s*=\s*(\d+)/.exec(compositor),
    'mip-generator SLOTS':        /var SLOTS\s*=\s*(\d+)/.exec(mipgen)
  };
  const values = [];
  Object.keys(found).forEach(function(k){
    ok(!!found[k], 'SLOTS declared in ' + k);
    if(found[k]) values.push([k, parseInt(found[k][1], 10)]);
  });
  const first = values.length ? values[0][1] : null;
  values.forEach(function(v){
    ok(v[1] === first, v[0] + ' = ' + v[1] + ' (must match ' + first + ')');
  });
  ok(first === C.SLOTS, 'SLOTS is ' + C.SLOTS + ' — the number these checks model');
}

//--- 2: the EMPTY sentinel agrees -----------------------------------------------
{
  ok(/const int EMPTY_ID = 255;/.test(splatGpu), 'SplatGPU GLSL: EMPTY_ID is 255');
  ok(/var EMPTY_ID\s*=\s*255/.test(compositor), 'TextureCompositor: EMPTY_ID is 255');
  ok(/EMPTY\s*=\s*255/.test(mipgen), 'mip-generator: EMPTY is 255');
  //The shader's guard is "id >= u_materialCount", which subsumes 255 for any real library.
  ok(/id\s*>=\s*u_materialCount/.test(frag), 'terrain.frag: out-of-range ids are treated as empty');
  ok(/id\s*>=\s*u_materialCount/.test(vert), 'terrain.vert: out-of-range ids are treated as empty');
}

//--- 3: index samplers are point-fetched, never filtered -------------------------
{
  //texelFetch takes integer texel coordinates and bypasses filtering entirely. A plain
  //texture()/textureLod() call on an index sampler would lerp material ids into unrelated
  //materials — the single most damaging regression available in this file.
  [['terrain.frag', frag], ['terrain.vert', vert]].forEach(function(pair){
    const name = pair[0], src = pair[1];
    //⚠ ONE ARRAY FOR WEIGHTS AND IDS: ids are the layers u_splatIdxLayers names, weights the
    //layers u_splatLayers names, both in u_splatArray, which has a linear filter for the weights'
    //one gating tap. So the rule is about the LAYER: a filtering fetch may never be handed an id
    //layer.
    const calls = src.match(/\btexture(Lod|Grad)?\s*\(\s*u_splatArray\b[^;]*;/g) || [];
    ok(calls.length > 0 && calls.every(c => /,\s*wLayer2?\)/.test(c)),
       name + ': every filtering fetch of u_splatArray names a weight layer (' + calls.length + ' weight taps)');
    //And the precision qualifier is what actually protects a packed byte: at mediump,
    //254 of the 256 values fail to round-trip through (b/255)*255 and floor() lands on an
    //unrelated material. Storage type does not save you; this line does.
    ok(/precision\s+highp\s+sampler2DArray\s*;/.test(src),
       name + ': declares precision highp sampler2DArray (index bytes are DATA)');

    const idxFetch = (src.match(/texelFetch\s*\(\s*u_splatArray\s*,\s*ivec3\(p, iL2?\)/g) || []).length;
    ok(idxFetch >= 2, name + ': both index halves are read with texelFetch (' + idxFetch + ')');
    //The weight halves must be point-fetched at the SAME texels, or a slot's weight would
    //come from a different place than the id it belongs to.
    const wFetch = (src.match(/texelFetch\s*\(\s*u_splatArray\b/g) || []).length - idxFetch;
    ok(wFetch >= 2, name + ': both weight halves are fetched at the same texels as the ids ('
       + wFetch + ')');
  });
  ok(/texelFetch\(u_childIdx/.test(splatGpu) && /texelFetch\(u_childIdx2/.test(splatGpu),
     'SplatGPU DOWN_FRAG: child index halves are read with texelFetch');
}

//--- 4: no linear mix survives on the splat path ---------------------------------
{
  //The old shader crossfaded the LOD morph with mix(weights, parentWeights, v_morphT).
  //That is exactly what the merge replaced; a reappearance means someone reintroduced
  //index-space interpolation.
  ok(!/mix\s*\(\s*weights/.test(frag), 'terrain.frag: no mix() crossfade of raw splat weights');
  ok(!/mix\s*\(\s*sw\b/.test(vert), 'terrain.vert: no mix() crossfade of raw splat weights');
  //The parent gather is now named by LAYER (u_splatLayers .z/.w are the parent's two
  //halves) rather than by a parent sampler, but it is the same second gatherSplatTile call
  //and the same merge-by-id.
  ok(/gatherSplatTile\s*\(\s*u_splatLayers\.z/.test(frag),
     'terrain.frag: the parent LOD is merged in, not mixed in');
  ok(/gatherSplatTile\s*\(\s*u_splatLayers\.z/.test(vert),
     'terrain.vert: the parent LOD is merged in, not mixed in');
}

//--- 5: the morph-band branch contains no implicit-LOD fetch ----------------------
{
  //resolveSplat calls gatherSplatTile from inside `if (morphT > 0.001)`, a NON-UNIFORM
  //branch. An implicit-LOD texture() there is undefined behaviour (the derivative is not
  //defined for inactive lanes). The upper-half gate must therefore be textureLod.
  [['terrain.frag', frag], ['terrain.vert', vert]].forEach(function(pair){
    const body = /void gatherSplatTile[\s\S]*?\n}/.exec(pair[1]);
    ok(!!body, pair[0] + ': gatherSplatTile found');
    if(!body) return;
    ok(!/[^d]texture\s*\(/.test(body[0]),
       pair[0] + ': gatherSplatTile uses no implicit-LOD texture() (undefined in a non-uniform branch)');
    ok(/textureLod\s*\(\s*u_splatArray\s*,[^;]*,\s*0\.0\s*\)/.test(body[0]),
       pair[0] + ': the upper-half gate is an explicit-LOD fetch at level 0');
  });
}

//--- 6: the old global channel uniforms are gone ---------------------------------
{
  //u_layerR..u_layerA2 / u_layerTiling / u_layerHeightBlend / u_layerDispScale WERE the
  //eight-materials-per-map ceiling. A leftover reference means some path still believes in
  //a whole-world channel mapping.
  ['u_layerR', 'u_layerA2', 'u_layerTiling', 'u_layerHeightBlend', 'u_layerDispScale'].forEach(function(u){
    ok(frag.indexOf(u) === -1, 'terrain.frag: ' + u + ' is gone');
    ok(vert.indexOf(u) === -1, 'terrain.vert: ' + u + ' is gone');
  });
  ok(/alandFieldFTexel\(FF_MATPARAMS,/.test(frag) && /alandFieldFTexel\(FF_MATPARAMS,/.test(vert),
     'both stages read per-material scalars from the material table instead');
}

//--- 7: the parameter table's channel meanings agree with the library -------------
{
  const lib = C.readSrc('src/js/runtime/shading/MaterialLibrary.js');
  //r = 1/tiling, g = heightBlend, b = dispScale, a = hasHeight. The shader indexes these by
  //swizzle, so a reordering in _buildParamsTex would silently swap tiling for relief depth.
  const build = /_buildParamsTex\s*=\s*function[\s\S]*?\n};/.exec(lib);
  ok(!!build, 'MaterialLibrary: _buildParamsTex found');
  if(build){
    const b = build[0];
    ok(/data\[i\*4\]\s*=\s*\(t > 0\) \? 1 \/ t/.test(b), 'paramsTex.r = 1/tiling');
    ok(/data\[i\*4 \+ 1\]\s*=\s*this\.heightBlend/.test(b), 'paramsTex.g = heightBlend');
    ok(/data\[i\*4 \+ 2\]\s*=\s*this\.dispScale/.test(b), 'paramsTex.b = displacementScale');
    ok(/data\[i\*4 \+ 3\]\s*=\s*this\.hasHeight/.test(b), 'paramsTex.a = hasHeight');
    //Row 1 carries the measured height-map span the shader normalizes by. It is a second
    //ROW rather than more channels precisely so row 0's order above stays pinned.
    ok(/new Float32Array\(n \* 4 \* 4\)/.test(b), 'paramsTex is N×4 (row 1 = height range, row 2 = emissive, row 3 = stochastic tiling)');
    ok(/data\[\(n \+ i\)\*4\]\s*=\s*lo/.test(b), 'paramsTex row1.r = heightLo');
    ok(/data\[\(n \+ i\)\*4 \+ 1\]\s*=\s*\(span > 1e-4\) \? 1 \/ span : 1/.test(b),
       'paramsTex row1.g = height gain, neutral 1 when there is no span');
    ok(/data\[\(2\*n \+ i\)\*4 \+ 3\]\s*=\s*ALand\.runtime\.MaterialLibrary\.emissiveNitsOf/.test(b),
       'paramsTex row2.a = emissive strength (nits)');
    ok(/data\[\(3\*n \+ i\)\*4\]\s*=\s*ALand\.runtime\.MaterialLibrary\.stochasticOf/.test(b),
       'paramsTex row3.r = stochastic tiling (MaterialLibrary.stochasticOf)');
    ok(/DataTexture\(data, n, 4,/.test(build.input.slice(build.index)),
       'and the texture is allocated with height 4');
  }
  //And the shader reads them back in that order.
  ok(/matParams\(slotId\[i\]\)\.r/.test(frag), 'terrain.frag: tiling comes from paramsTex.r');
  ok(/mp\.g/.test(frag), 'terrain.frag: height-blend strength comes from paramsTex.g');
  ok(/mp\.b/.test(vert), 'terrain.vert: relief depth comes from paramsTex.b');
  ok(/vec4 matParams2\(int id\)[\s\S]*?ivec2\(id, 1\)/.test(frag),
     'terrain.frag: matParams2 fetches row 1');
}

//--- 8: height blending is driven by the material, not a per-layer flag ------------
{
  const lib = C.readSrc('src/js/runtime/shading/MaterialLibrary.js');
  ok(/if\(!hasHeight\) return 0;/.test(lib),
     'MaterialLibrary: a material with no height map cannot height-blend');
  ok(/_HB_DEFAULT = 0\.3/.test(lib), 'MaterialLibrary: height blending defaults on at 0.3');
  //A height map that decodes to one constant value is a placeholder, not relief. Every
  //scaffolded world ships a flat mid-grey height.png, and counting those as relief switched
  //the blend block on for materials that all score the same height — which collapses it to
  //a hard argmax on coverage. This is the "blending looks binary" bug; keep the guard.
  //"No usable range" subsumes "constant" — _heightRange returns null for both, and that one
  //test replaced the old _isConstantMap call on this path.
  ok(/var hRange = hasHeight \? ALand\.runtime\.MaterialLibrary\._heightRange\(hData\) : null;/.test(lib) &&
     /if\(hasHeight && !hRange\) hasHeight = false;/.test(lib),
     'MaterialLibrary: a constant (or near-constant) height map does not count as relief');
  //hbTerm's neutral must stay 0.5 so a strength of 0 is bit-identical to the legacy fade.
  ok(/if \(strength < 0\.001\) return 0\.5;/.test(frag),
     'terrain.frag: strength 0 falls back to the neutral 0.5 (bit-exact legacy path)');
  //hbTerm returns the height NORMALIZED to the material's measured span, not a
  //strength-compressed mix. Real height maps cluster around mid-grey and use ~0.3 of the
  //range, so against a weight axis spanning 1.0 the height term could never reorder an
  //unequal split — 90/10 drove the minority material to exactly zero and every transition
  //was a plain cross-fade. Strength sets the WINDOW WIDTH instead (hbDepth). Normalization
  //and HB_S = 1.0 must move together: either one alone leaves the blend outvoted.
  ok(/vec4 hp = matParams2\(layer\);/.test(frag) &&
     /return clamp\(\(h - hp\.r\) \* hp\.g, 0\.0, 1\.0\);/.test(frag),
     'terrain.frag: hbTerm normalizes the height by the material\'s measured range');
  ok(/float hbDepth\(float strength\)/.test(frag) &&
     /HB_DEPTH_MIN \/ max\(strength, 0\.001\)/.test(frag),
     'terrain.frag: the keep-window width is derived from strength, not hard-coded');
  //HB_S must MATCH the weight axis (weights normalize to sum 1) or a coverage gap wider
  //than HB_S + hbD is unreachable by height no matter how much relief a material has.
  //HB_DEPTH_OFF must then span the whole candidate range, 1 + HB_S.
  ok(/HB_S = 1\.0/.test(frag),
     'terrain.frag: the height axis spans the same range as the weight axis (HB_S = 1.0)');
  ok(/HB_DEPTH_OFF = 2\.0/.test(frag),
     'terrain.frag: the off-window (2.0) spans the max candidate spread (1 + HB_S)');
  ok(/hbD < HB_DEPTH_OFF/.test(frag),
     'terrain.frag: a fully-soft fragment skips the block entirely (bit-exact cross-fade)');
}

//--- 9: the incremental coverage resolve's two classifiers stay in sync ------------
//_texWholeWorld ("a new tile may need work") and _texTileLocal ("that work can be done for
//one tile alone") together decide whether a layer is repaired incrementally or full-replayed.
//Add an op kind to _replayCoverage and forget these, and the layer is silently misclassified:
//too permissive means wrong coverage, too strict means the camera-jump stall comes back.
{
  //Every op kind / toolId _replayCoverage actually branches on.
  const branches = [
    [/op\.kind === 'transform'/, 'transform'],
    [/op\.kind === 'covgrid'/,   'covgrid'],
    [/op\.kind !== 'stroke'/,    'stroke'],
    [/toolId === 'bucket'/,      'bucket']
  ];
  branches.forEach(function(b){
    ok(b[0].test(compositor), "_replayCoverage still branches on '" + b[1] + "'");
  });

  const wholeWorld = /function _texWholeWorld\(layer\)\{[\s\S]*?\n  \}/.exec(compositor);
  const tileLocal  = /function _texTileLocal\(layer\)\{[\s\S]*?\n  \}/.exec(compositor);
  ok(!!wholeWorld, '_texWholeWorld exists');
  ok(!!tileLocal,  '_texTileLocal exists');
  if(wholeWorld && tileLocal){
    const both = wholeWorld[0] + tileLocal[0];
    ['bucket', 'transform', 'covgrid', 'blur', 'smudge'].forEach(function(kind){
      ok(both.indexOf("'" + kind + "'") >= 0,
         "the coverage classifiers account for '" + kind + "'");
    });
    //blur/smudge must be the TILE-LOCAL veto specifically (they read across tiles via the
    //brush snapshot), not merely listed as whole-world.
    ok(/blur/.test(tileLocal[0]) && /smudge/.test(tileLocal[0]),
       '_texTileLocal is what rejects blur/smudge');
    ok(/srcId/.test(tileLocal[0]),
       '_texTileLocal distinguishes a frozen-source paste from an in-place transform');
  }
}

//--- 10: nothing inside the replay bypasses the allow-set --------------------------
//_primeCoverage and the covgrid walk iterate director.splatCache directly instead of going
//through CoverageField, so the field's allow-set does not reach them. If either loses its
//explicit gate, a one-tile repair silently floods every resident tile again.
{
  ok(/function _primeCoverage\(director, store, level, allow\)/.test(compositor),
     '_primeCoverage takes an allow-set');
  const prime = /function _primeCoverage\([\s\S]*?\n  \}/.exec(compositor);
  ok(prime && /if\(allow && !allow\[id\]\) return;/.test(prime[0]),
     '_primeCoverage honours the allow-set');

  const replay = /function _replayCoverage\([\s\S]*?\n    return store\.tiles;/.exec(compositor);
  ok(!!replay, '_replayCoverage found');
  if(replay){
    const walks = replay[0].match(/splatCache\.map\.forEach\(function\(e, id\)\{\s*/g) || [];
    const gated = replay[0].match(/splatCache\.map\.forEach\(function\(e, id\)\{\s*\n\s*if\(allow && !allow\[id\]\) return;/g) || [];
    ok(walks.length === gated.length,
       'every splatCache walk inside the replay is gated by the allow-set',
       walks.length + ' walks, ' + gated.length + ' gated');
    //And every CoverageField built during a replay is handed the allow-set.
    const fields = replay[0].match(/new ALand\.runtime\.tools\.CoverageField\([^)]*\)/g) || [];
    ok(fields.length > 0 && fields.every(function(f){ return /allow/.test(f); }),
       'every CoverageField in the replay receives the allow-set',
       fields.join(' | '));
  }
}

//--- 11: the allow-set is checked before the store lookup -------------------------
//Order is load-bearing: consulting the store first would hand an already-resolved tile to
//the brush during a repair, painting it a second time.
{
  const cf = C.readSrc('src/js/runtime/tools/CoverageField.js');
  const get = /get: function\(id\)\{[\s\S]*?\n    \}/.exec(cf);
  ok(!!get, 'CoverageField.cache.get found');
  if(get){
    const iAllow = get[0].indexOf('self.allow');
    const iStore = get[0].indexOf('self.store.tiles[id]');
    ok(iAllow >= 0 && iStore >= 0 && iAllow < iStore,
       'CoverageField.cache.get checks the allow-set BEFORE the store lookup',
       'allow@' + iAllow + ' store@' + iStore);
  }
}

//--- 12: the coverage cache is pruned to the resident set -------------------------
//Incremental growth removed the full replay's implicit reset; pruning is now the only bound
//on how much coverage a layer can hold.
{
  ok(/function _texPrune\(director, entry\)/.test(compositor), '_texPrune exists');
  const ensure = /function _ensureCovers\([\s\S]*?\n  \}/.exec(compositor);
  ok(!!ensure, '_ensureCovers exists');
  if(ensure){
    //Strip comment lines: these functions are heavily commented, and a guard that matches
    //prose rather than code passes forever. (This one did, until it was mutation-tested.)
    const code = ensure[0].split('\n').filter(function(l){ return !/^\s*\/\//.test(l); }).join('\n');
    const iPrune = code.indexOf('_texPrune');
    const iMissing = code.indexOf('_texMissing');
    ok(iPrune >= 0 && iMissing >= 0 && iPrune < iMissing,
       '_ensureCovers prunes BEFORE computing the missing set');
    ok(/ops\.slice\(0, entry\.opCount\)/.test(code),
       '_ensureCovers repairs the entry\'s op range, not the caller\'s longer log');
    //Must mutate in place: _pushTexCkpt aliases the entry object into the undo ring.
    ok(/entry\.tiles\[id\] = fresh\[id\]/.test(code),
       '_ensureCovers merges into entry.tiles rather than rebinding it');
  }
}

C.done('check-invariants');
