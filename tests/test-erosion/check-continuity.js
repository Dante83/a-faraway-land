//check-continuity.js — channels must be CONNECTED runs down the drainage, not the
//isolated deep cells a p99-depth metric alone is satisfied by. The synthetic terrain
//drains toward +y, so the largest connected component of deeply-cut cells should span
//a large fraction of the grid along y.
const { loadEngine, makeTerrain, channelDepth, largestCutComponent, check, finish } = require('./common');

const Bake = loadEngine();
const WORLD = 4096, VSCALE = 200, n = 256;
const geom = { spacingWorld: WORLD / n, vScale: VSCALE };
const src = makeTerrain(n, 42);

console.log('baking 4096 m world at 256², strength 3 …');
const out = Bake.run({ grid: src, w: n, h: n, geom, params: { strength: 3, seed: 1337 } }).grid;

const p99 = channelDepth(src, out);
const comp = largestCutComponent(src, out, n, p99 * 0.25);
console.log(`deep-cut threshold=${(p99 * 0.25 * VSCALE).toFixed(2)} m  largest component: ${comp.cells} cells, x span ${comp.xSpan}, y span ${comp.ySpan}`);

check(comp.cells > 0, 'deep cuts exist at all', `${comp.cells} cells`);
check(comp.ySpan >= n / 2, 'largest channel system spans ≥ half the drainage axis', `ySpan=${comp.ySpan} (n=${n})`);

finish();
