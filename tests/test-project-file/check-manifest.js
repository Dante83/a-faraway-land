//check-manifest — the .aland file: magic tag, versioning, settings ownership, and
//the map.json hygiene that goes with it.
//
//The load-bearing behaviours, each of which has a specific failure mode if it breaks:
//  - a missing .aland is NORMAL (legacy/new project) and must synthesize silently
//  - a malformed .aland is NOT, and must refuse rather than present as default settings
//    (defaults would then be written back over the real ones on the next save)
//  - a FUTURE formatVersion must refuse, not half-read and re-save the loss
//  - settings must come from the project, not a global key shared by every world
const C = require('./common');

const MAGIC = 'A-LAND-PROJECT';
const MANIFEST = 'test-world/test-world.aland';

function manifestOnDisk(overrides){
  return JSON.stringify(Object.assign({
    __aland__: MAGIC, formatVersion: 1, name: 'test-world',
    created: 1, modified: 1,
    app: { schema: '0.1.0', editor: '0.1.0' },
    world: { map: 'map.json' },
    sidecars: { layers: 'layers.json' },
    settings: {}, session: {}
  }, overrides));
}

//--- naming ---------------------------------------------------------------------
{
  const B = C.loadWithManifest({});
  C.eq(B.manifestName(), 'test-world.aland', 'the manifest is named after the project');
  C.eq(B.manifestPath(), MANIFEST, 'manifestPath is write space');
  C.eq(B.manifestUrl(), '/projects/' + MANIFEST, 'manifestUrl is fetch space (the /projects mount)');
  C.eq(B.MANIFEST_MAGIC, MAGIC, 'the magic tag is exported for tooling');

  const other = C.loadWithManifest({ search: '?project=my-world' });
  C.eq(other.manifestName(), 'my-world.aland', 'the manifest follows the project id');
}

//--- the magic tag is first on disk -----------------------------------------------
//So `head -2` and `grep -rl A-LAND-PROJECT` both find a project without parsing it.
{
  const B = C.loadWithManifest({});
  return B.loadManifest({ version: '0.1.0' })
    .then(() => B.saveManifest())
    .then(() => {
      const written = B._disk[MANIFEST];
      const firstKey = Object.keys(JSON.parse(written))[0];
      C.eq(firstKey, '__aland__', 'the magic tag is the first key on disk');
      C.check(written.split('\n')[1].indexOf(MAGIC) >= 0, 'the magic tag lands on line 2 (greppable by head)');
      return run2();
    });
}

//--- synthesis, refusal, upgrade ---------------------------------------------------
function run2(){
  //A project with no .aland at all — the legacy case. Silent, and marked legacy.
  const legacy = C.loadWithManifest({});
  return legacy.loadManifest({ version: '0.1.0' })
    .then((doc) => {
      C.check(legacy.isManifest(doc), 'a synthesized manifest carries the magic tag');
      C.eq(doc.formatVersion, 1, 'synthesized at the current format version');
      C.eq(doc.name, 'test-world', 'synthesized with the project id as its name');
      C.eq(doc.app.schema, '0.1.0', 'synthesis records the map schema version');
      C.eq(legacy._manifestLegacy, true, 'a synthesized manifest is flagged legacy');
      C.eq(legacy._writes.length, 0, 'synthesis does NOT write on its own (first save does)');
    })

    //Seeding: the settings that used to live in global localStorage move in, once.
    .then(() => {
      const seeded = C.loadWithManifest({
        localStorage: {
          'aland.water.settings': JSON.stringify({ seaLevelM: 12 }),
          'aland.insolation.settings': JSON.stringify({ lat: 47.6 })
        }
      });
      return seeded.loadManifest({}).then(() => {
        C.eq(seeded.projectSettings('water').seaLevelM, 12,
          'water settings are seeded from the old global key');
        C.eq(seeded.projectSettings('insolation').lat, 47.6,
          'insolation settings are seeded from the old global key');
      });
    })

    //An existing manifest is read, and its settings win over any stale global key.
    .then(() => {
      const B = C.loadWithManifest({
        disk: { [MANIFEST]: manifestOnDisk({ settings: { water: { seaLevelM: 300 } } }) },
        localStorage: { 'aland.water.settings': JSON.stringify({ seaLevelM: 12 }) }
      });
      return B.loadManifest({}).then(() => {
        C.eq(B.projectSettings('water').seaLevelM, 300,
          'a real manifest wins over the leftover global localStorage key');
        C.eq(B._manifestLegacy, false, 'a real manifest is not flagged legacy');
      });
    })

    //Settings are per project. This is the leak the manifest exists to fix.
    .then(() => {
      const a = C.loadWithManifest({ search: '?project=world-a',
        disk: { 'world-a/world-a.aland': manifestOnDisk({ settings: { water: { seaLevelM: 5 } } }) } });
      const b = C.loadWithManifest({ search: '?project=world-b',
        disk: { 'world-b/world-b.aland': manifestOnDisk({ settings: { water: { seaLevelM: 900 } } }) } });
      return Promise.all([a.loadManifest({}), b.loadManifest({})]).then(() => {
        C.eq(a.projectSettings('water').seaLevelM, 5, 'world A keeps its own sea level');
        C.eq(b.projectSettings('water').seaLevelM, 900, 'world B keeps its own sea level (no leak)');
      });
    })

    //A file that is not ours must REFUSE, not fall back to defaults.
    .then(() => {
      const B = C.loadWithManifest({ quiet: true,
        disk: { [MANIFEST]: JSON.stringify({ some: 'other tool', formatVersion: 1 }) } });
      return B.loadManifest({}).then(
        () => C.check(false, 'a file without the magic tag must reject'),
        (err) => C.check(/missing the A-LAND-PROJECT tag/.test(err.message),
          'a file without the magic tag is refused, not read as defaults')
      );
    })
    .then(() => {
      const B = C.loadWithManifest({ quiet: true, disk: { [MANIFEST]: '{not json' } });
      return B.loadManifest({}).then(
        () => C.check(false, 'malformed JSON must reject'),
        (err) => C.check(/not valid JSON/.test(err.message), 'malformed JSON is refused with a readable reason')
      );
    })

    //A manifest from the FUTURE must refuse. Half-reading it drops the fields this
    //build does not know about, and the next save writes that loss back.
    .then(() => {
      const B = C.loadWithManifest({ quiet: true,
        disk: { [MANIFEST]: manifestOnDisk({ formatVersion: 99 }) } });
      return B.loadManifest({}).then(
        () => C.check(false, 'a newer format must reject'),
        (err) => C.check(/newer version of the editor/.test(err.message),
          'a newer formatVersion is refused with an explanation, not silently downgraded')
      );
    })

    //A valid but incomplete older doc is filled in rather than rejected.
    .then(() => {
      const B = C.loadWithManifest({ quiet: true,
        disk: { [MANIFEST]: JSON.stringify({ __aland__: MAGIC, formatVersion: 1, name: 'test-world' }) } });
      return B.loadManifest({}).then((doc) => {
        C.check(!!doc.settings && !!doc.session && !!doc.sidecars,
          'a manifest missing whole sections gets them filled in');
        C.eq(B._writes[0], MANIFEST, 'and the repair is persisted once, not re-derived every boot');
      });
    })

    //Round trip: what is written reads back identically.
    .then(() => {
      const B = C.loadWithManifest({});
      return B.loadManifest({ version: '0.1.0' })
        .then(() => B.setProjectSettings('water', { seaLevelM: 42 }))
        .then(() => {
          const reopened = C.loadWithManifest({ disk: B._disk });
          return reopened.loadManifest({}).then(() => {
            C.eq(reopened.projectSettings('water').seaLevelM, 42, 'settings round-trip through disk');
            C.eq(reopened._manifestLegacy, false, 'the reopened project is no longer legacy');
          });
        });
    })

    //Texture compression (settings.compression.textures): the default for a project that never
    //chose, a choice that survives a reopen, and an unknown value refused rather than stored.
    .then(() => {
      const B = C.loadWithManifest({});
      return B.loadManifest({ version: '0.1.0' })
        .then(() => {
          C.eq(B.textureCompression(), 'balanced', 'a project that never chose compresses textures at Balanced');
          return B.setTextureCompression('small');
        })
        .then(() => B.setTextureCompression('nonsense').then(() => false, () => true))
        .then((refused) => {
          C.check(refused, 'an unknown Texture compression level is refused');
          const reopened = C.loadWithManifest({ disk: B._disk });
          return reopened.loadManifest({}).then(() => {
            C.eq(reopened.textureCompression(), 'small', 'Texture compression round-trips through the .aland');
          });
        });
    })

    //Session cursors.
    .then(() => {
      const B = C.loadWithManifest({});
      return B.loadManifest({})
        .then(() => B.setProjectSession('activeLayerId', 'layer-7'))
        .then(() => {
          C.eq(B.projectSession('activeLayerId'), 'layer-7', 'a session cursor reads back');
          const reopened = C.loadWithManifest({ disk: B._disk });
          return reopened.loadManifest({}).then(() =>
            C.eq(reopened.projectSession('activeLayerId'), 'layer-7', 'a session cursor survives a reopen'));
        });
    })

    //--- map.json hygiene ---------------------------------------------------------
    //examples/test-world/map.json currently carries "_sources": {} in every material,
    //leaked from a live session by a whole-object write. map.json is a contract.
    .then(() => {
      const B = C.loadWithManifest({});
      const dirty = {
        version: '0.1.0',
        bounds: { size: 4096 },
        materials: [{ name: 'grass', albedo: 'a.png', _sources: { albedo: {} } }],
        sources: { height: { url: 'tiles/height/{lod}/{x}_{y}.png' } },
        _runtimeCache: { junk: true }
      };
      const clean = B.cleanMapJson(dirty);
      C.check(!('_sources' in clean.materials[0]), '_sources is stripped from materials');
      C.check(!('_runtimeCache' in clean), 'a top-level underscore key is stripped');
      C.eq(clean.materials[0].albedo, 'a.png', 'real material fields survive');
      C.eq(clean.materials[0].name, 'grass', 'material names survive');
      C.eq(clean.sources.height.url, 'tiles/height/{lod}/{x}_{y}.png', 'sources survive intact');
      C.eq(clean.bounds.size, 4096, 'bounds survive intact');
      C.check(Array.isArray(clean.materials), 'arrays stay arrays');
      C.check('_sources' in dirty.materials[0], 'the live object is NOT mutated (the runtime still needs it)');
    })

    //writeMapJson is the one way to persist, and it cleans on the way out.
    .then(() => {
      const B = C.loadWithManifest({});
      const director = {
        mapUrl: '/projects/test-world/map.json',
        mapJson: { version: '0.1.0', materials: [{ name: 'g', _sources: {} }] }
      };
      return B.loadManifest({})
        .then(() => B.writeMapJson(director))
        .then((ok) => {
          C.eq(ok, true, 'writeMapJson reports success');
          const onDisk = JSON.parse(B._disk['test-world/map.json']);
          C.check(!('_sources' in onDisk.materials[0]), 'writeMapJson strips runtime state on the way to disk');
          C.eq(B.manifest().app.schema, '0.1.0', 'writeMapJson keeps the manifest schema record honest');
        });
    })

    //A director pointing outside the project refuses rather than writing somewhere odd.
    .then(() => {
      const B = C.loadWithManifest({ quiet: true });
      return B.writeMapJson({ mapUrl: '/etc/map.json', mapJson: {} })
        .then((ok) => C.eq(ok, false, 'writeMapJson refuses a mapUrl outside the project mount'));
    })

    .then(() => C.finish());
}
