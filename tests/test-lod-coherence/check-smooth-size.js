//check-smooth-size.js — Smooth must not be brush-size dependent up close (2026-10-06).
//Dante: "speckle + smooth: small brushes are powerful, big ones do nothing". chooseSnapLod sent
//every brush over ~128 m to the coarse (4 m lattice) path even with LOD 0 loaded, and that path
//can't see speckle: 95-98 % removed at r=20/60, −1 % at r=150/250. Up close, any size now keeps
//full detail (snapLod 0). (From afar, speckle that isn't streamed can't be smoothed — by design.)
// Speckle + smooth: how much fine (speckle) and broad relief does one smooth stroke remove, per brush size?
// node probe.js [close|far]
const fs=require('fs'),path=require('path');const ROOT=path.resolve(__dirname,'../..');
const A={};for(const f of ['src/js/core/schema.js','src/js/core/tile-math.js','src/js/runtime/tools/registry.js','src/js/runtime/tools/smooth.js','src/js/runtime/tools/SelectionMask.js','src/js/runtime/streaming/TileCache.js','src/js/runtime/tools/HeightField.js','src/js/runtime/tools/BrushEngine.js'])new Function('ALand',fs.readFileSync(path.join(ROOT,f),'utf8'))(A);
const S=128,TILES=8,maxLod=3,VS=1000,tm=A.core.tileMath,HJ=A.core.heightJournal;
let seed=7;const rnd=()=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed/0x7fffffff;};
const spk=new Float32Array(1024*1024);for(let i=0;i<spk.length;i++)spk[i]=rnd()-0.5;
const prC=(x,z)=>0.45+0.03*Math.sin(x*0.02)*Math.cos(z*0.017);  // coarse lods: speckle box-averages to ~0
const pr=(x,z)=>{const xi=Math.min(1023,Math.round(x)),zi=Math.min(1023,Math.round(z));return 0.45+0.03*Math.sin(x*0.02)*Math.cos(z*0.017)+0.003*spk[zi*1024+xi];};  // 30 m hills + ±1.5 m speckle
const mode='close';let failures=0;const check=(ok,label,detail)=>{console.log(`[${ok?' ok ':'FAIL'}] ${label}${detail!=null?' — '+detail:''}`);if(!ok)failures++;};
for(const R of [20,60,150,250]){
  const map=new Map();const mk=(L,tx,ty)=>{const lws=S<<L,w=lws/(S-1),d=new Float32Array(S*S);for(let py=0;py<S;py++)for(let px=0;px<S;px++)d[py*S+px]=(L?prC:pr)(tx*lws+px*w,ty*lws+py*w);map.set(tm.tileId(L,tx,ty),{tile:{data:d,width:S,height:S,x:tx,y:ty,lod:L,texture:{}}});};
  for(let L=(mode==='close'?0:1);L<=maxLod;L++){const n=TILES>>L;for(let y=0;y<n;y++)for(let x=0;x<n;x++)mk(L,x,y);}
  const dir={_ready:true,heightSource:{tileSize:S,maxLod},heightPinLod:2,heightCache:{map,get:id=>{const e=map.get(id);return e?e.tile:null}},mapJson:{bounds:{size:[1024,1024],heightEncoding:[0,VS]}},worldAuthority:{invalidateTile(){}},_modifiedHeightTiles:new Set(),_heightJournal:new Map()};
  const be=new A.runtime.tools.BrushEngine(dir),field=new A.runtime.tools.HeightField(dir),tool=A.runtime.tools.registry.get('smooth');
  const snapLod=be.chooseSnapLod(R,512,512);
  // one stroke: dabs every 10% of diameter along a line through the centre
  const sp=Math.max(0.5,0.2*R);for(let x=512-1.5*R;x<=512+1.5*R;x+=sp)be.applyStroke({tool,field,worldX:x,worldZ:512,radius:R,strength:0.5,params:{passes:4},snapLod});
  if(mode!=='close'){for(let ty=0;ty<TILES;ty++)for(let tx=0;tx<TILES;tx++){mk(0,tx,ty);const t=map.get(tm.tileId(0,tx,ty)).tile;HJ.picks(dir._heightJournal,0,tx,ty,S).forEach((d,i)=>{const nv=t.data[i]+d;t.data[i]=nv<0?0:nv>1?1:nv;});}}
  const hAt=(gx,gz)=>{const tx=Math.min(TILES-1,Math.floor(gx/(S-1))),ty=Math.min(TILES-1,Math.floor(gz/(S-1)));return map.get(tm.tileId(0,tx,ty)).tile.data[(gz-ty*(S-1))*S+(gx-tx*(S-1))]*VS;};
  // speckle energy = rms of 4-neighbour Laplacian over the inner brush band; compare to pristine
  const wpp=S/(S-1);let e0=0,e1=0,c=0;const r=Math.round(0.4*R);
  for(let z=512-r;z<=512+r;z++)for(let x=512-R;x<=512+R;x++){const p=(X,Z)=>pr(X*wpp,Z*wpp)*VS;
    const l0=4*p(x,z)-p(x-1,z)-p(x+1,z)-p(x,z-1)-p(x,z+1),l1=4*hAt(x,z)-hAt(x-1,z)-hAt(x+1,z)-hAt(x,z-1)-hAt(x,z+1);e0+=l0*l0;e1+=l1*l1;c++;}
  // broad relief: rms of (heights minus their 2R-wide average) along the stroke centreline band, before/after
  const box=(f,x,z,k)=>{let a=0,n=0;for(let dz=-k;dz<=k;dz+=2)for(let dx=-k;dx<=k;dx+=2){a+=f(x+dx,z+dz);n++;}return a/n;};
  const P=(X,Z)=>pr(X*wpp,Z*wpp)*VS;let b0=0,b1=0,bc=0;const K=Math.max(8,Math.round(R/2));
  for(let z=512-r;z<=512+r;z+=3)for(let x=Math.round(512-0.8*R);x<=512+0.8*R;x+=3){const s0=box(P,x,z,3)-box(P,x,z,K),s1=box(hAt,x,z,3)-box(hAt,x,z,K);b0+=s0*s0;b1+=s1*s1;bc++;}
  const removed=1-Math.sqrt(e1/e0);
  check(snapLod===0&&removed>0.8,`r=${R} up close: one Smooth stroke removes most of the speckle`,`${(removed*100).toFixed(0)} % (snapLod ${snapLod}; big brushes were −1 %)`);
}
console.log(failures?`\n${failures} check(s) FAILED`:'\nall checks passed');process.exit(failures?1:0);
