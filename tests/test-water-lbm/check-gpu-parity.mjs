//check-gpu-parity.mjs — the GPU stepper against the CPU reference, scene by scene.
//
//  node check-gpu-parity.mjs            real GPU through ANGLE/Vulkan
//  SWIFTSHADER=1 node ...               software rasterizer (no GPU needed; slow)
//  RAW=1 node ...                       print every metric and assert nothing
//
//WHAT PARITY MEANS HERE. fp32 against fp64, so not bitwise. Every parity scene pins dtMax so
//both solvers walk the same clock (see gpu-scenes.js), and the thresholds below are set from
//measured behaviour with room to spare — they are regression tripwires, not physics.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, fetchThree, evaluateInPage } from './gpu-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

//Per scene: [metric, limit, how to read it]. `d` is the scene's result row.
const LIMITS = {
  'lake-at-rest': [
    ['still water stays still (GPU max |u|)', d => d.gpuMaxU, 1e-4, 'm/s'],
    ['depth matches the CPU reference', d => d.depthMax, 1e-6, 'm'],
    ['volume holds', d => Math.abs(d.gpuVol - d.vol0) / d.vol0, 1e-7, 'rel']
  ],
  'lake-at-rest-high': [
    ['still at 1200 m up (the bed offset does its job)', d => d.gpuMaxU, 1e-4, 'm/s'],
    ['depth matches the CPU reference', d => d.depthMax, 1e-6, 'm'],
    ['volume holds', d => Math.abs(d.gpuVol - d.vol0) / d.vol0, 1e-7, 'rel']
  ],
  'dry-island': [
    ['nothing climbs the island', d => d.gpuIsland, 1e-3, 'm'],
    ['depth matches the CPU reference', d => d.depthMax, 1e-6, 'm'],
    ['volume holds', d => Math.abs(d.gpuVol - d.vol0) / d.vol0, 1e-7, 'rel']
  ],
  'channel-manning': [
    ['steady speed vs Manning', d => Math.abs(d.gpuU - d.uMan) / d.uMan, 0.02, 'rel'],
    ['steady speed vs the CPU reference', d => Math.abs(d.gpuU - d.cpuU) / d.cpuU, 1e-3, 'rel']
  ],
  'dam-break': [
    ['shock front within a cell of the CPU reference', d => Math.abs(d.gpuFront - d.cpuFront), 1, 'cells'],
    ['depth matches the CPU reference', d => d.depthMax, 1e-5, 'm']
  ],
  'creek': [
    ['depth matches the CPU reference on wet ground', d => d.depthMaxWet, 1e-5, 'm'],
    ['depth rms across the field', d => d.depthRms, 1e-6, 'm'],
    ['outflow matches the CPU reference', d => Math.abs(d.gpuOut - d.cpuOut) / Math.max(d.cpuOut, 1e-9), 1e-4, 'rel'],
    ['inflow matches the CPU reference', d => Math.abs(d.gpuIn - d.cpuIn) / Math.max(d.cpuIn, 1e-9), 1e-4, 'rel'],
    ['no depth was clipped negative', d => d.clipped, 1e-6, 'm']
  ],
  'cfl-dt': [
    ['the reduction chain picks the CPU\'s time step', d => Math.abs(d.gpuDt - d.cpuDt) / d.cpuDt, 1e-6, 'rel'],
    ['and the same simulated clock', d => Math.abs(d.gpuTime - d.cpuTime) / d.cpuTime, 1e-5, 'rel']
  ]
};

const { server, port } = await serve();
let failures = 0;
try {
  await fetchThree();
  const url = `http://127.0.0.1:${port}/tests/test-water-lbm/gpu-page.html` +
              (process.env.SCENE ? `?scene=${process.env.SCENE}` : '');
  const { value, logs } = await evaluateInPage(url, 'window.runAll()');
  if(!value) throw new Error('the page returned nothing\n' + logs.join('\n'));
  if(value.error) throw new Error(value.error + '\n' + logs.join('\n'));
  console.log('GPU: ' + value.info.renderer + (value.info.floatRT ? '' : '  (NO float render targets!)'));
  console.log('');
  for(const d of value.results){
    const speed = d.cpuMs / Math.max(d.gpuMs, 1e-9);
    console.log(`--- ${d.name}  (${d.steps} steps, ${d.wetCells} wet cells)  cpu ${d.cpuMs.toFixed(0)} ms / gpu ${d.gpuMs.toFixed(0)} ms = ${speed.toFixed(1)}x`);
    if(process.env.RAW) console.log('    ' + JSON.stringify(d));
    for(const [label, get, limit, unit] of (LIMITS[d.name] || [])){
      const v = get(d), ok = v <= limit && v === v;
      if(!ok && !process.env.RAW) failures++;
      console.log(`${ok ? 'ok   ' : 'FAIL '} ${label}: ${v.toExponential(2)} ${unit} (limit ${limit})`);
    }
  }
} finally {
  server.close();
}
if(failures){ console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nall parity checks pass');
