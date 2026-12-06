//check-stream.js — a compiled world's object LODs, streamed (ObjectScene + ObjectInstancer), on a
//real WebGL2 context with A-Frame's THREE.
//
//A model ships three levels (lod0 full detail, lod1, lod2 coarse), each a different colour so the
//test can tell which one draws; a plain model ships one; a third sits far beyond the draw distance.
//  · load: the streamed model arrives COARSE ONLY (lod2), the far one not at all (deferred)
//  · approach: the finer levels are fetched as the camera nears — before they are needed
//    (prefetch) — and slot into the LIVE entry: no rebuild, the transform cache survives
//  · the drawn level follows the distance, falling back to the nearest loaded level meanwhile
//  · leave: once unwanted and over budget, the fine levels are evicted (never the coarsest),
//    their GPU memory released, and the coarse level draws again
//  · the far model loads when the camera comes within reach of it
//
//  AFRAME_DIST=/path/aframe.min.js node tests/test-object-lod/check-stream.js
const fs = require('fs'), path = require('path'), http = require('http'), os = require('os');
const { execSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const { chromium } = (() => { try{ return require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); }catch(_){ return require('playwright'); } })();

(async () => {
  const AFRAME = process.env.AFRAME_DIST || null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aland-lodstream-'));
  const requests = [];
  const SCRIPTS = ['src/js/runtime/shading/MaterialKTX2.js', 'src/js/vendor/gltf-exporter.js',
                   'src/js/runtime/objects/ObjectLibrary.js', 'src/js/runtime/objects/ObjectInstancer.js',
                   'src/js/runtime/objects/ObjectScene.js'];
  const PAGE = `<!doctype html><script src="${AFRAME ? '/_af.js' : 'https://aframe.io/releases/1.8.0/aframe.min.js'}"></script>
<script>window.ALand = { core: {}, runtime: {} };</script>
${SCRIPTS.map((s) => `<script src="/${s}"></script>`).join('\n')}`;
  const server = http.createServer(async (q, res) => {
    const u = decodeURIComponent(new URL(q.url, 'http://x').pathname);
    if(q.method === 'POST' && u.startsWith('/t/')){
      const chunks = []; for await (const c of q) chunks.push(c);
      const f = path.join(tmp, u.slice(3)); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.concat(chunks));
      return res.end('{}');
    }
    if(u === '/'){ res.setHeader('Content-Type', 'text/html'); return res.end(PAGE); }
    const f = u === '/_af.js' ? AFRAME : u.startsWith('/t/') ? path.join(tmp, u.slice(3)) : path.join(ROOT, u);
    if(u.startsWith('/t/')) requests.push(u.slice(3));
    if(!f || !fs.existsSync(f)){ res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', u.endsWith('.js') ? 'text/javascript' : 'application/octet-stream'); res.end(fs.readFileSync(f));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await b.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.goto('http://127.0.0.1:' + server.address().port + '/');

  //--- the models: exported in the page with three's GLTFExporter, posted to the test server ----------
  await page.evaluate(async () => {
    const put = async (name, color, seg) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1, seg, seg, seg), new THREE.MeshStandardMaterial({ color }));
      m.position.y = 1;
      const g = new THREE.Group(); g.add(m);
      const buf = await new Promise((ok, no) => new THREE.GLTFExporter().parse(g, ok, no, { binary: true }));
      await fetch('/t/' + name, { method: 'POST', body: buf });
    };
    await put('objects/tree/lod0.glb', 0xff0000, 8);    //red: full detail
    await put('objects/tree/lod1.glb', 0x00ff00, 2);    //green
    await put('objects/tree/lod2.glb', 0x0000ff, 1);    //blue: coarse
    await put('objects/rock/lod0.glb', 0x888888, 1);
    await put('objects/far/lod0.glb', 0x444444, 1);
    await put('objects/fence/lod0.glb', 0xaaaaaa, 4);
    await put('objects/fence/lod1.glb', 0x555555, 1);
  });
  requests.length = 0;

  let failed = false;
  const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if(!c) failed = true; };

  const r = await page.evaluate(async () => {
    const OS = ALand.runtime.ObjectScene, OI = ALand.runtime.ObjectInstancer;
    OS.STREAM.tickMs = 0;
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 5000);
    const renderer = new THREE.WebGLRenderer({ canvas: document.createElement('canvas') });
    const director = { sceneEl: { renderer, object3D: scene, camera }, camera, parentObject3D: scene,
                       getHeightAt: () => 0, invalidateSunShadows(){}, invalidateSunShadowMaps(){}, invalidateSunShadowObjects(){} };
    const inst = director._objectInstancer = new OI(director);
    inst.setDrawDistance(400, 500);
    const doc = {
      kind: 'aland-objects-scene', version: 1,
      assets: [
        { id: 'tree', url: 'objects/tree/lod0.glb', lods: [{ url: 'objects/tree/lod1.glb' }, { url: 'objects/tree/lod2.glb' }],
          bounds: { minY: 0, spanXZ: 1, spanY: 2 }, config: { customLods: [{ screen: 30 }, { screen: 8 }] } },
        { id: 'rock', url: 'objects/rock/lod0.glb', config: {} },
        { id: 'far', url: 'objects/far/lod0.glb', config: {} },
        { id: 'pine', url: 'objects/tree/lod0.glb', lods: [{ url: 'objects/tree/lod1.glb' }, { url: 'objects/tree/lod2.glb' }],
          bounds: { minY: 0, spanXZ: 1, spanY: 2 }, config: { customLods: [{ screen: 30 }, { screen: 8 }] } },
        //One instance at the camera's feet (so the asset STARTS at lod0) and one far away.
        { id: 'grove', url: 'objects/tree/lod0.glb', lods: [{ url: 'objects/tree/lod1.glb' }, { url: 'objects/tree/lod2.glb' }], size: { x: 1, y: 2, z: 1 },
          bounds: { minY: 0, spanXZ: 1, spanY: 2 }, config: { customLods: [{ screen: 30 }, { screen: 8 }] } }
      ],
      layers: [{ id: 'L', instances: [
        { id: 't1', assetId: 'tree', x: 0, z: 0 }, { id: 't2', assetId: 'tree', x: 1.5, z: 0 },
        { id: 'r1', assetId: 'rock', x: 5, z: 5 },
        { id: 'f1', assetId: 'far', x: 3000, z: 0 }, { id: 'p1', assetId: 'pine', x: 1000, z: 1000 },
        { id: 'g1', assetId: 'grove', x: 0, z: 98 }, { id: 'g2', assetId: 'grove', x: 0, z: -100 } ] }]
    };
    camera.position.set(0, 1, 100); camera.lookAt(0, 1, 0); camera.updateMatrixWorld();
    const out = {};
    const report = await OS._render(director, '/t/map.json', doc);
    const S = director._objectStream, tree = () => inst._byAsset.tree;
    const levelCounts = () => tree().levels.map((l) => l.count);
    const settle = async (n) => {                       //ticks, as the director would, until loads land
      for(let i = 0; i < (n || 40); i++){
        camera.updateMatrixWorld();
        inst.tickLod(camera.position.clone(), camera);
        await new Promise((ok) => setTimeout(ok, 30));
        if(S.stats().inflight === 0 && i > 4) break;
      }
      renderer.render(scene, camera);
    };
    out.report = report;
    out.atLoad = { treeState: S.stream.tree.state.slice(), deferred: Object.keys(S.deferred), rockState: S.stream.rock.state.slice() };
    //NEVER A FINER STAND-IN. The grove starts at lod0 (its near instance wants it). With the
    //streamer held, the far instance has nothing coarse enough: it must not be drawn at lod0.
    out.groveLoad = S.stream.grove.state.slice();
    const keepInflight = OS.STREAM.inflight; OS.STREAM.inflight = 0;
    camera.updateMatrixWorld(); inst.tickLod(camera.position.clone(), camera);
    out.groveHeld = inst._byAsset.grove.levels.map((l) => l.count);
    OS.STREAM.inflight = keepInflight;
    await settle(8);
    out.groveLater = { counts: inst._byAsset.grove.levels.map((l) => l.count), state: S.stream.grove.state.slice() };
    out.far = { counts: levelCounts(), state: S.stream.tree.state.slice() };
    const entry0 = tree(), xf0 = entry0._xfSrc;

    //walk in: 40 m (lod2 drawn, lod1 prefetched) → 12 m (lod1 drawn, lod0 prefetched) → 3 m (lod0)
    camera.position.set(0, 1, 40); camera.lookAt(0, 1, 0); await settle();
    out.at40 = { counts: levelCounts(), state: S.stream.tree.state.slice(), want: Array.from(tree()._want) };
    camera.position.set(0, 1, 12); camera.lookAt(0, 1, 0); await settle();
    out.at12 = { counts: levelCounts(), state: S.stream.tree.state.slice() };
    camera.position.set(0, 1, 3); camera.lookAt(0, 1, 0); await settle();
    out.at3 = { counts: levelCounts(), state: S.stream.tree.state.slice() };
    out.sameEntry = tree() === entry0 && tree()._xfSrc === xf0;
    out.protosFinest = tree().protos === tree().levels[0].protos;
    const bytesNear = S.stats().bytes;

    //walk away and squeeze the budget: the fine levels go, the coarse one stays and draws
    OS.STREAM.budgetMB = 0; OS.STREAM.evictAfterS = 0;
    camera.position.set(0, 1, 300); camera.lookAt(0, 1, 0); await settle(10);
    out.away = { counts: levelCounts(), state: S.stream.tree.state.slice(), bytes: S.stats().bytes, bytesNear,
                 lod0Empty: tree().levels[0].meshes.length === 0 && tree().levels[0].protos.length === 0 };
    //and back: it fetches them again
    OS.STREAM.budgetMB = 1024; OS.STREAM.evictAfterS = 15;
    camera.position.set(0, 1, 3); camera.lookAt(0, 1, 0); await settle();
    out.back = { counts: levelCounts(), state: S.stream.tree.state.slice() };

    //the far model: deferred until the camera is within reach
    camera.position.set(2900, 1, 0); camera.lookAt(3000, 1, 0); await settle();
    out.farLoaded = { state: S.stream.far.state.slice(), deferred: Object.keys(S.deferred), drawn: !!(inst._byAsset.far && inst._byAsset.far.levels[0].count) };
    //DIRECTION OF TRAVEL. Teleport 400 m from the pine, stand still, then fly at it at 100 m/s.
    //Standing still, nothing finer than coarse is wanted from there; flying, full detail is fetched
    //from ~110 m out, where a stationary camera would not want it until ~30 m.
    camera.position.set(1000, 1, 1400); camera.lookAt(1000, 1, 1000); await settle(6);
    out.pineStill = S.stream.pine.state.slice();
    let distAtL0 = null;
    for(let z = 1400; z > 1000 && distAtL0 === null; z -= 3){
      camera.position.set(1000, 1, z); camera.lookAt(1000, 1, 1000); camera.updateMatrixWorld();
      inst.tickLod(camera.position.clone(), camera);
      if(S.stream.pine.state[0] !== 'idle') distAtL0 = z - 1000;
      await new Promise((ok) => setTimeout(ok, 30));
    }
    out.distAtL0 = distAtL0;
    out.stats = OS.stats();
    out.glErr = renderer.getContext().getError();
    return out;
  });
  console.log('    at load: ' + JSON.stringify(r.atLoad) + ' · report ' + JSON.stringify(r.report));
  ok(r.atLoad.treeState.join() === 'idle,idle,loaded' && r.atLoad.rockState[0] === 'loaded',
     'load: the streamed model arrives coarse only (lod2); the plain one whole');
  ok(r.atLoad.deferred.sort().join() === 'far,pine' && r.report.deferred === 2, 'a model with nothing within reach of the camera is not downloaded at all');
  ok(r.groveLoad.join() === 'loaded,idle,idle', 'an asset with an instance at the camera starts at lod0 (' + r.groveLoad + ')');
  ok(r.groveHeld.join() === '1,0,0', 'its FAR instance is not drawn at lod0 while its own level is missing (' + r.groveHeld + ')');
  ok(r.groveLater.counts.join() === '1,0,1' && r.groveLater.state[2] === 'loaded', '…and appears at lod2 once that arrives (' + r.groveLater.counts + ')');
  ok(r.far.counts.join() === '0,0,2', 'from 100 m both instances draw the coarse level (' + r.far.counts + ')');
  console.log('    at 40 m: counts ' + r.at40.counts + ', state ' + r.at40.state + ', want ' + r.at40.want.map((w) => w === null || w > 1e30 ? '∞' : Math.round(w)));
  ok(r.at40.counts[2] === 2 && r.at40.state[1] === 'loaded', 'at 40 m: still coarse on screen, and lod1 already fetched (prefetch)');
  ok(r.at12.counts[1] === 2 && r.at12.state[0] === 'loaded', 'at 12 m: lod1 draws, and lod0 is already in hand before it is needed');
  ok(r.at3.counts[0] === 2, 'at 3 m: full detail (' + r.at3.counts + ')');
  ok(r.sameEntry, 'every level slotted into the live entry: no rebuild, the transform cache survived');
  ok(r.protosFinest, 'physics sees the finest level now loaded (entry.protos follows it)');
  console.log('    away: counts ' + r.away.counts + ', state ' + r.away.state + ', bytes ' + r.away.bytesNear + ' → ' + r.away.bytes);
  ok(r.away.state.join() === 'idle,idle,loaded' && r.away.lod0Empty, 'walking away over budget evicts lod0 and lod1, never the coarsest');
  ok(r.away.bytes < r.away.bytesNear && r.away.counts[2] === 2, '…the memory is released and the coarse level draws again');
  ok(r.back.counts[0] === 2 && r.back.state[0] === 'loaded', 'coming back fetches full detail again');
  ok(r.farLoaded.state[0] === 'loaded' && r.farLoaded.deferred.indexOf('far') < 0 && r.farLoaded.drawn, 'the far model loads and draws once the camera comes within reach');
  ok(r.pineStill.join() === 'idle,idle,loaded', 'standing 400 m away: the pine is coarse only');
  ok(r.distAtL0 !== null && r.distAtL0 >= 90, 'flying at it, full detail is requested ' + r.distAtL0 + ' m out (a stationary camera: ~30 m)');
  console.log('    ObjectScene.stats(): ' + JSON.stringify(r.stats));
  ok(r.stats && r.stats.models.tree && /L0/.test(r.stats.models.tree), 'ObjectScene.stats() reports each model\'s resident levels');
  ok(r.glErr === 0 && !errs.length, 'no WebGL or page errors' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));
  await b.close(); server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? '✗ check-stream: FAILED' : '✓ check-stream: all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
