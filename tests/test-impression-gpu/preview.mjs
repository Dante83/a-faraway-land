//preview — renders preview.html (footprints on a sand patch, the real GPU windows) to a PNG.
//  SWIFTSHADER=1 node tests/test-impression-gpu/preview.mjs out.png [query, e.g. ground=snow&sun=20]
import fs from 'node:fs';
import { evaluateInPage, serve, fetchThree } from '../test-water-lbm/gpu-harness.mjs';
await fetchThree();
const { server, port } = await serve();
const file = process.argv[2] || 'footprints.png', query = process.argv[3] || '';
const { value, logs } = await evaluateInPage('http://127.0.0.1:' + port + '/tests/test-impression-gpu/preview.html?' + query,
  `(async () => { for (let i = 0; i < 1200 && !window.__done; i++) await new Promise(r => setTimeout(r, 100)); return window.__result; })()`, { timeout: 300000 });
server.close();
if(!value || value.errors.length || !value.png){ console.log(value ? value.errors.join('\n') : 'no result'); console.log(logs.slice(-10).join('\n')); process.exit(1); }
fs.writeFileSync(file, Buffer.from(value.png.split(',')[1], 'base64'));
console.log('wrote ' + file + ' (' + value.prints + ' prints)');
process.exit(0);
