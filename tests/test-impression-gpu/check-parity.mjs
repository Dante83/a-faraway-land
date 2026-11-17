//check-parity — the GPU footprint windows draw exactly what ImpressionField.valuesAt() says
//(see page.html). Run: SWIFTSHADER=1 node tests/test-impression-gpu/check-parity.mjs
import { evaluateInPage, serve, fetchThree } from '../test-water-lbm/gpu-harness.mjs';
await fetchThree();
const { server, port } = await serve();
const expr = `(async () => { for (let i = 0; i < 600 && !window.__done; i++) await new Promise(r => setTimeout(r, 100));
  return window.__result || { errors: ['page never finished'] }; })()`;
const { value, logs } = await evaluateInPage('http://127.0.0.1:' + port + '/tests/test-impression-gpu/page.html' + (process.env.ONLY != null ? '?only=' + process.env.ONLY : ''), expr, { timeout: 180000 });
server.close();
let failed = 0;
const ok = (c, m) => { console.log((c ? '[ ok ] ' : '[FAIL] ') + m); if(!c) failed++; };
if(!value || value.errors.length){ console.log((value && value.errors.join('\n')) || 'no result'); console.log(logs.slice(-20).join('\n')); process.exit(1); }
ok(value.nonzero > 1500, 'the prints cover ' + value.nonzero + ' of ' + value.checked + ' texels (' + value.prints + ' prints)');
ok(value.sum[0] > 0 && value.sum[1] > 0 && value.sum[2] > 0, 'all three channels are exercised: dent, water, rim');
//half floats: ~3 significant digits; dents are centimetres
ok(value.worst[0] < 3e-4, 'dent matches the CPU law: worst ' + value.worst[0].toExponential(2) + ' m ' + JSON.stringify(value.at[0]));
ok(value.worst[1] < 2e-3, 'water matches: worst ' + value.worst[1].toExponential(2) + ' ' + JSON.stringify(value.at[1]));
ok(value.worst[2] < 3e-4, 'rim matches: worst ' + value.worst[2].toExponential(2) + ' m ' + JSON.stringify(value.at[2]));
ok(value.far, 'the far window is drawn too');
console.log(failed ? '[FAIL] ' + failed + ' problem(s)' : '[ ok ] GPU windows = CPU law');
process.exit(failed ? 1 : 0);
