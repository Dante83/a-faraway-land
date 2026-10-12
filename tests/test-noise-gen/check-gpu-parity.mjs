//check-gpu-parity.mjs — NoiseGenGPU's GLSL against the NoiseField CPU reference.
//
//  node check-gpu-parity.mjs            real GPU through ANGLE/Vulkan
//  SWIFTSHADER=1 node ...               software rasterizer (no GPU needed)
//
//Bit parity is NOT required (NoiseField header: a generated grid is the single
//producer downstream), but the GLSL must be the SAME SHAPE — a mirror that
//forgot a v3 branch or packed a uniform wrong shows up as a large p99, while
//fp32-vs-fp64 drift only flips the odd texel at a hash threshold or strata
//line (those are what `max` catches, so it is not asserted). Diffs are a
//fraction of the field's own span. Needs headless Chrome (shares the water
//suite's harness and its cached three).
import { serve, fetchThree, evaluateInPage } from '../test-water-lbm/gpu-harness.mjs';

const P50 = 1e-5, P99 = 1e-3;   //measured ≤3e-7 / ≤5e-5 on a 4070 (2026-10-12)
const { server, port } = await serve();
let failures = 0;
try {
  await fetchThree();
  const { value, logs } = await evaluateInPage(`http://127.0.0.1:${port}/tests/test-noise-gen/gpu-page.html`, 'window.runAll()');
  for(const l of logs) if(/EXCEPTION|ERROR|error/i.test(l)) console.log('  page: ' + l);
  for(const r of value){
    const ok = !r.error && r.p50 < P50 && r.p99 < P99;
    if(!ok) failures++;
    console.log(`[${ok ? ' ok ' : 'FAIL'}] v${r.version} ${r.type.padEnd(10)} ` +
      (r.error ? r.error : `p50 ${r.p50.toExponential(1)}  p99 ${r.p99.toExponential(1)}  max ${r.max.toExponential(1)}  (span ${r.span.toFixed(1)} m)`));
  }
} finally { server.close(); }
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
