//glb-fixture.mjs — a small but real GLB for the object-texture KTX2 tests: three quads side by side,
//each wearing a different kind of texture, every image embedded in the binary chunk.
//
//  quad 0  base colour = an opaque JPEG (1500x750: over maxTex 1024, not square, not a power of 2)
//          normal      = a PNG normal map (bumps)
//  quad 1  base colour = a PNG with real transparency, alphaMode MASK (a foliage card)
//  quad 2  base colour = a flat opaque PNG; metallicRoughness = an ORM PNG
//
//Images are made with ffmpeg (which the size pass needs anyway) and the repo's own PNG writer.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function ff(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  if (r.status !== 0) throw new Error('ffmpeg: ' + String(r.stderr).slice(-300));
}

//Images as files in `dir`, and the GLB built from them. Returns { glb, files }.
export function buildFixture(dir, K) {
  fs.mkdirSync(dir, {recursive: true});
  const f = (n) => path.join(dir, n);
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=1500x750:duration=1', '-frames:v', '1', '-q:v', '3', f('albedo.jpg')]);
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=256x256:duration=1,format=rgba,geq=r=r(X\\,Y):g=g(X\\,Y):b=b(X\\,Y):a=if(gt(mod(X\\,32)\\,16)\\,255\\,0)',
      '-frames:v', '1', f('leaf.png')]);
  const W = 256;
  const nrm = new Uint8Array(W * W * 4), orm = new Uint8Array(W * W * 4), flat = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    const dx = Math.sin(x / 9) * 0.5, dy = Math.cos(y / 7) * 0.5, l = Math.hypot(dx, dy, 1);
    nrm[i] = Math.round((dx / l * 0.5 + 0.5) * 255); nrm[i + 1] = Math.round((dy / l * 0.5 + 0.5) * 255);
    nrm[i + 2] = Math.round((1 / l * 0.5 + 0.5) * 255); nrm[i + 3] = 255;
    orm[i] = 255; orm[i + 1] = Math.round(x / W * 255); orm[i + 2] = Math.round(y / W * 255); orm[i + 3] = 255;
  }
  for (let i = 0; i < flat.length; i += 4) { flat[i] = 120; flat[i + 1] = 90; flat[i + 2] = 60; flat[i + 3] = 255; }
  fs.writeFileSync(f('normal.png'), K.encodePng(nrm, W, W, false));
  fs.writeFileSync(f('orm.png'), K.encodePng(orm, W, W, false));
  fs.writeFileSync(f('flat.png'), K.encodePng(flat, 64, 64, true));

  const images = [['albedo.jpg', 'image/jpeg'], ['normal.png', 'image/png'], ['leaf.png', 'image/png'],
                  ['flat.png', 'image/png'], ['orm.png', 'image/png']].map(([n, mime]) => ({bytes: fs.readFileSync(f(n)), mime}));

  //Geometry: three unit quads at x = 0, 1.5, 3, facing +Z, uv 0..1.
  const pos = [], uv = [], idx = [];
  for (let q = 0; q < 3; q++) {
    const ox = q * 1.5;
    pos.push(ox, 0, 0, ox + 1, 0, 0, ox + 1, 1, 0, ox, 1, 0);
    uv.push(0, 1, 1, 1, 1, 0, 0, 0);
  }
  for (let q = 0; q < 3; q++) idx.push(0, 1, 2, 0, 2, 3);
  const views = [], chunks = [];
  let off = 0;
  const addView = (buf, target) => {
    const v = {buffer: 0, byteOffset: off, byteLength: buf.length};
    if (target) v.target = target;
    views.push(v); chunks.push(buf); off += buf.length;
    const pad = (4 - (off % 4)) % 4; if (pad) { chunks.push(Buffer.alloc(pad)); off += pad; }
    return views.length - 1;
  };
  const accessors = [];
  for (let q = 0; q < 3; q++) {
    const p = Buffer.from(new Float32Array(pos.slice(q * 12, q * 12 + 12)).buffer);
    const t = Buffer.from(new Float32Array(uv.slice(q * 8, q * 8 + 8)).buffer);
    const ix = Buffer.from(new Uint16Array(idx.slice(q * 6, q * 6 + 6)).buffer);
    const ox = q * 1.5;
    accessors.push({bufferView: addView(p, 34962), componentType: 5126, count: 4, type: 'VEC3', min: [ox, 0, 0], max: [ox + 1, 1, 0]});
    accessors.push({bufferView: addView(t, 34962), componentType: 5126, count: 4, type: 'VEC2'});
    accessors.push({bufferView: addView(ix, 34963), componentType: 5123, count: 6, type: 'SCALAR'});
  }
  const imgs = images.map((im) => ({bufferView: addView(im.bytes), mimeType: im.mime}));
  const json = {
    asset: {version: '2.0', generator: 'a-land test fixture'},
    scene: 0, scenes: [{nodes: [0, 1, 2]}],
    nodes: [0, 1, 2].map((q) => ({mesh: q, name: 'quad' + q})),
    meshes: [0, 1, 2].map((q) => ({primitives: [{attributes: {POSITION: q * 3, TEXCOORD_0: q * 3 + 1}, indices: q * 3 + 2, material: q}]})),
    materials: [
      {name: 'stone', pbrMetallicRoughness: {baseColorTexture: {index: 0}, metallicFactor: 0}, normalTexture: {index: 1}},
      {name: 'leaf', pbrMetallicRoughness: {baseColorTexture: {index: 2}, metallicFactor: 0}, alphaMode: 'MASK', alphaCutoff: 0.5, doubleSided: true},
      {name: 'metal', pbrMetallicRoughness: {baseColorTexture: {index: 3}, metallicRoughnessTexture: {index: 4}}}
    ],
    samplers: [{magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497}],
    textures: [0, 1, 2, 3, 4].map((i) => ({sampler: 0, source: i})),
    images: imgs,
    accessors, bufferViews: views,
    buffers: [{byteLength: off}]
  };
  const bin = Buffer.concat(chunks);
  const jb = Buffer.from(JSON.stringify(json), 'utf8');
  const jp = Buffer.concat([jb, Buffer.alloc((4 - (jb.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(12); head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + jp.length + 8 + bin.length, 8);
  const ch = (len, type) => { const h = Buffer.alloc(8); h.writeUInt32LE(len, 0); h.writeUInt32LE(type, 4); return h; };
  const glb = Buffer.concat([head, ch(jp.length, 0x4e4f534a), jp, ch(bin.length, 0x004e4942), bin]);
  fs.writeFileSync(f('model.glb'), glb);
  return {glb: f('model.glb'), files: {albedo: f('albedo.jpg'), normal: f('normal.png'), leaf: f('leaf.png'), flat: f('flat.png'), orm: f('orm.png')}};
}

//The JSON chunk of a GLB.
export function glbJson(buf) {
  const jl = buf.readUInt32LE(12);
  return JSON.parse(buf.slice(20, 20 + jl).toString('utf8'));
}
