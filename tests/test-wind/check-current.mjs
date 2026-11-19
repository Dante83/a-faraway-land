//check-current.mjs — the underwater current, in a real (headless) browser.
//
//Renders one instanced 2 m kelp strip from the side and measures where its tip lands. Proves the
//PLUMBING (the GLSL compiles in the lit pass, a depth twin and a caster-style pass; the per-asset
//toggle, the flex, the global switch and the clock all reach the vertex), which a node suite
//cannot. SWIFTSHADER=1 if there is no GPU.
import { evaluateInPage, serve, fetchThree } from '../test-water-lbm/gpu-harness.mjs';

await fetchThree();
const { server, port } = await serve();
let failed = 0;
const ok = (c, m) => { console.log((c ? '[ ok ] ' : '[FAIL] ') + m); if (!c) failed++; };
try {
  const { value: r, logs } = await evaluateInPage(`http://127.0.0.1:${port}/tests/test-wind/current-page.html`,
    `new Promise(res => { const w = () => (window.__result && window.__result.done) ? res(window.__result) : setTimeout(w, 50); w(); })`);
  ok(r.ok && !r.errors.length, 'lit pass, depth twin and caster all compile' + (r.errors.length ? '\n' + r.errors.join('\n') : ''));
  if (r.ok) {
    const xs = r.samples.map(s => s && s.x);
    const f = (v) => v == null ? 'null' : v.toFixed(2);
    console.log('       tip x (m): off ' + f(r.off && r.off.x) + ' | t=0..7 s: ' + xs.map(f).join(' '));
    ok(r.off && Math.abs(r.off.x) < 0.1 && r.off.y > 1.8, 'current off: the strip stands straight (tip at x ' + f(r.off.x) + ', y ' + f(r.off.y) + ')');
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    ok(mean > 0.3, 'current on: it leans DOWNSTREAM (+x) on average (' + f(mean) + ' m)');
    ok(Math.max(...xs) - Math.min(...xs) > 0.15, 'the swell moves it: tip travels ' + f(Math.max(...xs) - Math.min(...xs)) + ' m over a period');
    ok(r.samples.every(s => s && s.y > 0.5 && Math.hypot(s.x, s.y) < 2.1), 'length-preserving: the tip never leaves the 2 m circle about the root');
    ok(r.flexZero && Math.abs(r.flexZero.x) < 0.1, 'flex 0 holds it straight');
    ok(r.disabled && Math.abs(r.disabled.x) < 0.1, 'setCurrent({enabled:false}) freezes it upright');
    ok(r.afterWindEdit && Math.abs(r.afterWindEdit.x - xs[2]) < 0.05, 'a later setWindPlant does not switch the current off');
  }
  if (!r.ok) console.log(logs.join('\n'));
} finally { server.close(); }
if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
console.log('\nthe current sways the kelp');
