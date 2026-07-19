//check-accessor — the accessor fallback chain and map.json validation.
//
//The fallbacks are load-bearing, not defensive: every other test suite builds a
//mapJson carrying only verticalRange, and every un-migrated project on disk looks
//the same way. If heightEncoding stopped falling back, all of that would silently
//decode against [0,1] — a one-metre-tall world.
const C = require('./common');

const ALand = C.loadRuntime();
const enc = (b) => ALand.core.heightEncoding({ bounds: b });
const auth = (b) => ALand.core.authoringRange({ bounds: b });
const eq = (a, b) => Array.isArray(a) && a[0] === b[0] && a[1] === b[1];

//--- Fallback chain --------------------------------------------------------
{
  C.check(eq(enc({ heightEncoding: [-50, 2000], verticalRange: [0, 220] }), [-50, 2000]),
    'heightEncoding wins when both are present');
  C.check(eq(enc({ verticalRange: [0, 100] }), [0, 100]),
    'heightEncoding falls back to verticalRange (pre-migration map)');
  C.check(eq(enc({}), [0, 1]),
    'heightEncoding falls back to [0,1] when bounds carries neither');
  C.check(eq(ALand.core.heightEncoding(null), [0, 1]),
    'heightEncoding survives a null mapJson');
  C.check(eq(ALand.core.heightEncoding({}), [0, 1]),
    'heightEncoding survives a mapJson with no bounds');

  C.check(eq(auth({ heightEncoding: [-50, 2000], verticalRange: [0, 220] }), [0, 220]),
    'authoringRange returns verticalRange when both are present');
  C.check(eq(auth({ heightEncoding: [-50, 2000] }), [-50, 2000]),
    'authoringRange falls back to the encoding when no authoring range is set');
  C.check(eq(auth({}), [0, 1]),
    'authoringRange falls back to [0,1]');
}

//--- No amplitude factor lives on the map ---------------------------------
//Brush amplitude is absolute metres converted through the encoding span alone. An
//authoring-range-derived factor was the earlier design; its absence is deliberate,
//and its return would silently re-couple brush feel to world scale.
{
  C.check(typeof ALand.core.authorScale === 'undefined',
    'ALand.core.authorScale is gone — amplitude does not derive from the authoring range');
}

//--- Validation ------------------------------------------------------------
{
  const base = {
    version: '0.1.0',
    sources: { height: { type: 'heightmap-png', url: 'u/{lod}/{x}_{y}.png', tileSize: 256, maxLod: 4 } },
    materials: [], layers: []
  };
  const validate = (bounds) => ALand.core.validateMap(Object.assign({}, base, { bounds }));

  const ok = validate({ size: [4096, 4096], heightEncoding: [-50, 2000], verticalRange: [-50, 220] });
  C.check(ok.valid && ok.warnings.length === 0,
    `a well-formed split map validates clean — ${ok.errors.concat(ok.warnings).join('; ') || 'no messages'}`);

  const legacy = validate({ size: [4096, 4096], verticalRange: [-50, 2000] });
  C.check(legacy.valid, 'a pre-migration map (verticalRange only) still validates');

  const noVert = validate({ size: [4096, 4096] });
  C.check(noVert.valid, 'bounds with no vertical fields at all still validates (both are optional)');

  const badShape = validate({ size: [4096, 4096], heightEncoding: [100] });
  C.check(!badShape.valid && /heightEncoding must be \[min, max\]/.test(badShape.errors.join(';')),
    'a malformed heightEncoding is an ERROR, not a silent mis-decode');

  const inverted = validate({ size: [4096, 4096], verticalRange: [500, 100] });
  C.check(!inverted.valid && /verticalRange must have max > min/.test(inverted.errors.join(';')),
    'an inverted verticalRange is rejected');

  const outside = validate({ size: [4096, 4096], heightEncoding: [0, 500], verticalRange: [-100, 900] });
  C.check(outside.valid && /falls outside/.test(outside.warnings.join(';')),
    'authoring beyond the envelope WARNS but still loads — the terrain is fine, the ceiling just clamps');
}

C.finish();
