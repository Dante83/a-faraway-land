//check-input.js — BakeInputAssembler must produce a uniform, seam-free grid from
//LOD-0 tiles regardless of which tiles are "resident" (sync), fetched (async), or
//missing (fallback / diffusion). This is the input side of the mottled-mess bug:
//the old sampler nearest-sampled mixed-LOD LRU tiles and read 0 where uncached.
const path = require('path');
const fs = require('fs');
const { check, finish } = require('./common');

const ASSEMBLER_PATH = path.resolve(__dirname, '../../src/js/runtime/terrain/BakeInputAssembler.js');
function loadAssembler(){
  const ALand = {};
  new Function('ALand', fs.readFileSync(ASSEMBLER_PATH, 'utf8'))(ALand);
  return ALand.runtime.terrain.BakeInputAssembler;
}
const A = loadAssembler();

//Analytic world: smooth, seam-free by construction, so any seam/hole in the output
//is the assembler's fault. Edge-aligned tiles share border texels like the real bake.
const WORLD = 1024, TILE = 256, TEX = 256;   //4×4 LOD-0 tiles, 256 texels spanning 256 world units
const f = (wx, wz) => 0.5 + 0.25 * Math.sin(wx * 0.005) * Math.cos(wz * 0.004);
function makeTile(tx, ty){
  const data = new Float32Array(TEX * TEX);
  const wpp = TILE / (TEX - 1);              //edge-aligned: texel 0 ON min edge, texel N-1 ON max edge
  for(let py = 0; py < TEX; py++){
    for(let px = 0; px < TEX; px++){
      data[py * TEX + px] = f(tx * TILE + px * wpp, ty * TILE + py * wpp);
    }
  }
  return { data, width: TEX, height: TEX };
}

const n = 128;
let maxConcurrent = 0, inFlight = 0, progressEnd = 0;

//Tile (1,1): sync "resident". Tile (2,2): missing → fallback. Everything else: async fetch.
const getTile = (tx, ty) => {
  if(tx === 1 && ty === 1) return makeTile(tx, ty);
  if(tx === 2 && ty === 2) return Promise.resolve(null);
  inFlight++; if(inFlight > maxConcurrent) maxConcurrent = inFlight;
  return new Promise(res => setTimeout(() => { inFlight--; res(makeTile(tx, ty)); }, 1));
};

A.assemble({
  n, worldX: WORLD, worldZ: WORLD, tileSize: TILE,
  getTile, fallbackAt: (wx, wz) => f(wx, wz), concurrency: 4,
  onProgress: fr => { progressEnd = fr; }
}).then(grid => {
  check(!!grid, 'assembler returns a grid');
  if(!grid) return finish();

  //Every cell (including the failed tile's, via fallback) matches the analytic surface.
  let maxErr = 0, seamErr = 0, interiorStep = 0;
  for(let j = 0; j < n; j++){
    const wz = (j + 0.5) / n * WORLD;
    for(let i = 0; i < n; i++){
      const wx = (i + 0.5) / n * WORLD;
      const e = Math.abs(grid[j * n + i] - f(wx, wz));
      if(e > maxErr) maxErr = e;
    }
  }
  check(maxErr < 2e-3, 'grid matches the analytic surface everywhere', `max err=${maxErr.toExponential(2)}`);

  //Seam-freeness: the max x-step across tile-boundary columns must be comparable to
  //interior steps (a residency seam shows up as a jump at the boundary column).
  const boundaryI = new Set();
  for(let t = 1; t < WORLD / TILE; t++){
    boundaryI.add(Math.round(t * TILE / WORLD * n));   //output column nearest each tile edge
  }
  for(let j = 0; j < n; j++){
    for(let i = 1; i < n; i++){
      const step = Math.abs(grid[j * n + i] - grid[j * n + i - 1]);
      if(boundaryI.has(i)){ if(step > seamErr) seamErr = step; }
      else if(step > interiorStep) interiorStep = step;
    }
  }
  check(seamErr <= interiorStep * 1.5 + 1e-4, 'no seams at tile boundaries',
        `boundary step=${seamErr.toExponential(2)} interior=${interiorStep.toExponential(2)}`);

  check(maxConcurrent <= 4, 'fetch concurrency respected', `max in flight=${maxConcurrent}`);
  check(progressEnd === 1, 'progress reaches 1', `end=${progressEnd}`);

  //Second run: no fallback either → the failed tile's cells must be DIFFUSED from
  //neighbours (finite, in range), never left as 0-holes.
  return A.assemble({ n, worldX: WORLD, worldZ: WORLD, tileSize: TILE, getTile }).then(g2 => {
    let bad = 0;
    for(let k = 0; k < n * n; k++){
      const v = g2[k];
      if(!Number.isFinite(v) || v < 0.2 || v > 0.8) bad++;   //f ranges [0.25, 0.75]
    }
    check(bad === 0, 'missing-tile cells diffused (no zero-holes)', `${bad} bad cells`);
    finish();
  });
}).catch(err => { check(false, 'assembler threw', err.message); finish(); });
