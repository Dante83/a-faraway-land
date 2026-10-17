//check-fv-overlap.mjs — two creeks whose shallow-water boxes overlap (gpu-overlap-page.html).
//
//  node check-fv-overlap.mjs
//
//Before 2026-10-16 the boxes were solved one after the other. The second started with the
//first one's water but none of its inflow, drained it and wrote it back dry, which left a
//straight cutoff along the second box's edge (island-sholes, z 2512). This runs the pass
//from before the fix (from git, so the comparison stays honest) and the current one on the
//same scene.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { serve, fetchThree, evaluateInPage } from './gpu-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OLD_REV = process.env.OLD_REV || '5960a31';
let failures = 0;
const check = (name, ok, detail) => {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  (' + detail + ')' : ''));
  if(!ok) failures++;
};

await fetchThree();
const oldFile = path.join(HERE, '.cache', 'WaterFVBake.' + OLD_REV + '.js');
fs.writeFileSync(oldFile, execSync(`git show ${OLD_REV}:src/js/runtime/terrain/WaterFVBake.js`, { cwd: HERE }));

const { server, port } = await serve();
try {
  const url = `http://127.0.0.1:${port}/tests/test-water-lbm/gpu-overlap-page.html`;
  const run = async src => (await evaluateInPage(url, `window.runOverlap(${JSON.stringify(src)})`, { timeout: 1200000 })).value;
  const before = await run('/tests/test-water-lbm/.cache/' + path.basename(oldFile));
  const after = await run('/src/js/runtime/terrain/WaterFVBake.js');
  for(const [name, r] of [['before (' + OLD_REV + ')', before], ['after', after]]){
    console.log(`${name}: ${r.stats.boxes.length} domain(s); worst straight edge ${r.worst.n} cells on ${r.worst.axis} ${r.worst.at}; ` +
                `creek A wet cells in B's box ${r.wetA}`);
    for(const b of r.stats.boxes) console.log(`   box ${JSON.stringify(b.box)} merged ${b.merged || 1}, edge ${b.touchedEdge}, converged ${b.converged}`);
  }
  console.log('');
  //Creek A's box grows into ground creek B's box covers; B is solved second.
  check('the scene reproduces the bug before the fix: B erases A\'s water', before.wetA < 0.5 * after.wetA,
        before.wetA + ' vs ' + after.wetA + ' cells');
  check('creek A keeps its water where the boxes overlap', after.wetA >= before.wetA, before.wetA + ' -> ' + after.wetA);
  //Creek A's own north bank is straight for a dozen cells or so: its D8 ribbon is a grid row
  //on a grid-aligned plane. The cutoff before the fix ran 70 cells down B's box edge.
  check('no straight cutoff after the fix', after.worst.n < 20, after.worst.n + ' cells on ' + after.worst.axis + ' ' + after.worst.at);
  check('every domain ends off its rim', after.stats.boxes.every(b => b.touchedEdge <= 8),
        after.stats.boxes.map(b => b.touchedEdge).join(', '));
} finally {
  server.close();
}
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
