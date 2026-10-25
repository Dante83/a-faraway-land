//WaterFVBake — milestone 3: the shallow-water solver as a pass over D8's solve, in the editor.
//
//WHERE IT SITS. `generateWaterSolve` (editor/src/layer-bridge.js) samples the bed, runs the D8
//worker and parks the result. This runs BETWEEN those two, taking D8's fields as its initial
//state and handing back the same arrays, in the same units, with the same `bodies` and
//`waterfalls`. Nothing downstream knows: the preview, WaterTileExport, the tiles and a-water
//all see an ordinary solve. Behind `settings.water.params.lbm` (see PARAMS).
//
//WHAT D8 DECIDES AND WHAT THIS DECIDES. D8 still decides WHERE water goes: routing, discharge,
//which cells are ocean, which are a lake body, and the carve. This decides what the surface
//does once it is there — the thing a steepest-descent router cannot answer. So a cell's body
//class survives; its level, depth and velocity do not.
//
//THE ACTIVE DOMAIN. Solving all of a 4096² world would be 16.8M cells and about a gigabyte of
//render targets, and nearly all of it is ocean or dry ground. Instead the flowing-and-lake
//cells are labelled into connected COMPONENTS, and each component's bounding box (plus a
//margin) is solved on its own. Creeks that never meet each other never share a domain; the sea
//is not simulated at all, only held. That also buys a bigger time step, because the CFL
//reduction no longer sees 8 m of ocean.
//
//BOUNDARIES, translated from what D8 exported (the same rules the headless harness measured in
//hero-creek/survey/world-scene.js):
//  - a water intent becomes a mass source spread over a DISC sized so one step adds ~2 mm.
//    A point cannot take 16.6 m³/s: at dt 0.02 s that is 33 cm in one cell in one step.
//  - ocean cells are held at sea level, so a river meets the sea instead of pouring off an edge.
//  - a lake body deeper than `lakeFreezeM` is held at D8's level; a shallower pond is simulated,
//    which is how a pond finds its own shoreline and its own outlet split.
//  - the box edge is open (zero-gradient); the margin puts it on dry ground or in held sea.
//
//STILL BODIES STAY STILL — WHERE THEY ARE ACTUALLY STILL. a-water's contract is that a lake has
//exactly zero velocity and zero energy, so a body cell keeps D8's zeros. But "body" is D8's
//footprint, and D8 stamps a pond's body down its outlet channel: on hero-creek the main outlet
//shipped 1.16 m of water at exactly 0.000 m/s, and the pond's outflow split — the headline
//number this solver exists to fix, D8's 0/100 — came out of the export as 0/100 again.
//So a body cell is kept still only while the solution agrees it is still (|u| <= stillSpeedM,
//5 cm/s); above that it ships its real current and energy, while STAYING the body D8 found —
//retyping it would contradict map.json's `bodies`. A quiet lake keeps its bit-exact zeros; a
//spillway runs. `stillBodies: false` ships every current.
//
//hero-creek is the case that makes this concrete: 3232 of its 3234 pond cells move faster than
//5 cm/s, because its "pond" is a wide spot in a river carrying 13-23 m3/s, not a lake.
//
//ENERGY comes out better than it went in: D8 estimates Froude from hydraulic geometry, while
//this has a real depth and a real velocity, so energy = min(1, Fr/froudeWhitewater) with
//Fr = |u|/sqrt(g h), and the river/whitewater type follows `whitewaterTypeAt` as before.
//
//PARAMS: `settings.water.params.lbm`, either `true` or an object:
//  { tMax: 3000, chunkT: 50, marginM: 16, lakeFreezeM: 3, sourceDhPerStepM: 0.002,
//    dtInterval: 1, maxCells: 4194304, stillBodies: true, stillSpeedM: 0.05, spillWarn: 2.5,
//    shipMinDepthM: 0.03, growTries: 6, detectFalls: true, fallSlopeDeg: 30, fallMinDropM: 2,
//    fallMinUnitQ: 0.05, fallMinDischargeM3s: 0.5, fallDedupeM: 4 }
//shipMinDepthM: flowing water thinner than this ships dry (a-water's FLOW_FADE_MIN_M, 3 cm).
//growTries: how many times a domain whose flow reaches its rim is re-solved in a bigger box.
//Two was not enough for a creek fanning over a wide beach; each try adds 4 * margin per side.
//detectFalls and the fall* params: falls on water the solver routed where D8 did not (detectFalls()).
//They are appended to `o.waterfalls` when the caller hands D8's list in.
//
//ASYNC ON PURPOSE: it yields to the browser between chunks, so a 30 s solve does not freeze
//the editor, and `onProgress` moves while it runs.
//
//Classic ES5.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){

  var G = 9.81;
  var T_OCEAN = 0, T_LAKE = 1, T_RIVER = 2, T_WHITE = 3;

  var DEF = {
    tMax: 3000, chunkT: 50, marginM: 16, lakeFreezeM: 3.0, sourceDhPerStepM: 0.002,
    dtEstS: 0.02, dtInterval: 1, maxCells: 4194304, stillBodies: true, stillSpeedM: 0.05, spillWarn: 2.5,
    minComponentCells: 12, shipMinDepthM: 0.03, growTries: 6,
    detectFalls: true, fallSlopeDeg: 30, fallMinDropM: 2, fallMinUnitQ: 0.05, fallMinDischargeM3s: 0.5, fallDedupeM: 4
  };

  function available(renderer){
    var GPU = ALand.runtime.terrain.WaterFVGPU;
    return !!(GPU && GPU.available(renderer));
  }

  //The cells this solver owns: wet, and not the sea.
  function activeMask(type, depth, w, h){
    var N = w * h, m = new Uint8Array(N);
    for(var i = 0; i < N; i++) m[i] = (depth[i] > 0 && type[i] !== T_OCEAN) ? 1 : 0;
    return m;
  }

  //Separable dilation by r cells (prefix sums, so it costs two passes whatever r is).
  function dilate(mask, w, h, r){
    var out = new Uint8Array(w * h), tmp = new Uint8Array(w * h), row = new Int32Array(Math.max(w, h) + 1), x, y;
    for(y = 0; y < h; y++){
      for(x = 0; x < w; x++) row[x + 1] = row[x] + mask[y * w + x];
      for(x = 0; x < w; x++){
        var a = Math.max(0, x - r), b = Math.min(w, x + r + 1);
        tmp[y * w + x] = (row[b] - row[a]) > 0 ? 1 : 0;
      }
    }
    for(x = 0; x < w; x++){
      for(y = 0; y < h; y++) row[y + 1] = row[y] + tmp[y * w + x];
      for(y = 0; y < h; y++){
        var c = Math.max(0, y - r), d = Math.min(h, y + r + 1);
        out[y * w + x] = (row[d] - row[c]) > 0 ? 1 : 0;
      }
    }
    return out;
  }

  //Domains to solve: connected components of the DILATED active mask (4-way).
  //
  //WHY DILATED. Labelling D8's wet cells directly splits a creek wherever D8 left a gap — at a
  //waterfall above all, where the fall is its own thing. Solved separately, the downstream piece
  //has no inflow at all: it drains what it started with and dries up, which is exactly what
  //hero-creek's fall did on the first run here (the reach below it went dry while the reach
  //above ran). Dilating by the margin first links anything closer than 2*margin, so a fall, a
  //chute or a culvert keeps its creek in one domain, and the box already carries its margin.
  function components(mask, w, h, margin, minCells){
    var grown = dilate(mask, w, h, margin);
    var N = w * h, label = new Int32Array(N).fill(-1), out = [], stack = new Int32Array(N);
    for(var s0 = 0; s0 < N; s0++){
      if(label[s0] >= 0 || !grown[s0]) continue;
      var id = out.length, top = 0, wetCells = 0;
      var x0 = s0 % w, x1 = x0, y0 = (s0 / w) | 0, y1 = y0;
      stack[top++] = s0; label[s0] = id;
      while(top > 0){
        var i = stack[--top], x = i % w, y = (i / w) | 0;
        if(mask[i]) wetCells++;
        if(x < x0) x0 = x; if(x > x1) x1 = x;
        if(y < y0) y0 = y; if(y > y1) y1 = y;
        var nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
        for(var k = 0; k < 4; k++){
          var j = nb[k];
          if(j < 0 || label[j] >= 0 || !grown[j]) continue;
          label[j] = id; stack[top++] = j;
        }
      }
      out.push({ id: id, cells: wetCells, x0: x0, x1: x1, y0: y0, y1: y1 });
    }
    return { label: label, list: out.filter(function(c){ return c.cells >= minCells; }) };
  }

  //Lake bodies inside a box, so the deep ones can be held at their level. Read from D8's
  //ORIGINAL depth/type (ctx.d8), never the live arrays: a domain grown and solved again starts
  //from its first attempt's write-back, where drained lake cells had lost their lake type and
  //came back simulated as river. With D8's per-cell `body` the cells group by body id, so one
  //body is one level however its cells touch; without it, 8-connected (as WaterSolve claims
  //them: 4-connected split a lake joined only at corners into a held part and a simulated part
  //with its own surface). `user` marks a hand-placed lake, held whatever its depth: a lake ends
  //the rivers that reach it, and simulated it would fill with them and spill.
  function lakeBodies(d8, w, h, box){
    var type = d8.type, depth = d8.depth, bedM = d8.bedM, body = d8.body, meta = d8.bodies;
    var seen = new Uint8Array(w * h), bodiesOut = [], byId = {}, stack = [];
    for(var y = box.y0; y <= box.y1; y++) for(var x = box.x0; x <= box.x1; x++){
      var s = y * w + x;
      if(seen[s] || type[s] !== T_LAKE || !(depth[s] > 0)) continue;
      var id = body ? body[s] : -1, b;
      if(id >= 0){
        b = byId[id];
        if(!b){
          b = byId[id] = { cells: [], maxDepth: 0, level: 0, user: !!(meta && meta[id] && meta[id].kind === 'lake' && !meta[id].auto) };
          bodiesOut.push(b);
        }
        seen[s] = 1; b.cells.push(s);
        if(depth[s] > b.maxDepth){ b.maxDepth = depth[s]; b.level = bedM[s] + depth[s]; }
        continue;
      }
      b = { cells: [], maxDepth: 0, level: 0, user: false };
      stack.length = 0; stack.push(s); seen[s] = 1;
      while(stack.length){
        var i = stack.pop(); b.cells.push(i);
        if(depth[i] > b.maxDepth){ b.maxDepth = depth[i]; b.level = bedM[i] + depth[i]; }
        var ix = i % w, iy = (i / w) | 0;
        for(var dy = -1; dy <= 1; dy++) for(var dx = -1; dx <= 1; dx++){
          if(!dx && !dy) continue;
          var nx = ix + dx, ny = iy + dy;
          if(nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var j = ny * w + nx;
          if(seen[j] || type[j] !== T_LAKE || !(depth[j] > 0) || (body && body[j] >= 0)) continue;
          seen[j] = 1; stack.push(j);
        }
      }
      bodiesOut.push(b);
    }
    return bodiesOut;
  }

  //OVERLAPPING BOXES ARE ONE DOMAIN. Two components can be further apart than 2*margin and
  //still have bounding boxes that overlap: an L-shaped creek's box covers ground its
  //neighbour's water reaches. Solved one after the other, the second box starts with the
  //first one's water but none of its inflow, so the water drains away and the write-back calls
  //it dry. That leaves a straight cutoff along the second box's edge (island-sholes,
  //2026-10-16: a creek's beach fan ended on a line at z 2512). Merging them puts both creeks
  //and both sources in one solve. A union too big for maxCells stays split, and the write-back
  //ownership in solveBox keeps it from erasing the other box's water.
  function mergeOverlaps(list, maxCells){
    var merged = true;
    while(merged){
      merged = false;
      for(var a = 0; a < list.length && !merged; a++) for(var b = a + 1; b < list.length && !merged; b++){
        var A = list[a].box, B = list[b].box;
        if(A.x1 < B.x0 || B.x1 < A.x0 || A.y1 < B.y0 || B.y1 < A.y0) continue;
        var U = { x0: Math.min(A.x0, B.x0), y0: Math.min(A.y0, B.y0),
                  x1: Math.max(A.x1, B.x1), y1: Math.max(A.y1, B.y1) };
        if((U.x1 - U.x0 + 1) * (U.y1 - U.y0 + 1) > maxCells) continue;
        var ca = list[a].comp, cb = list[b].comp;
        list[a] = { box: U, comp: { id: ca.id, cells: ca.cells + cb.cells,
                                    x0: U.x0, x1: U.x1, y0: U.y0, y1: U.y1,
                                    merged: (ca.merged || 1) + (cb.merged || 1) } };
        list.splice(b, 1);
        merged = true;
      }
    }
    return list;
  }

  //FALLS THE SOLVE FOUND. D8 exports a fall wherever ITS route steps down a face, and this pass
  //kept that list, so water the solver sends somewhere D8 never routed it — a braid spilling
  //over a shoulder, a second channel down a cliff (island-sholes' steep island: 5-65 cm
  //channels down 45° faces, no fall on any of them) — went over its drop as a stretched
  //heightfield. This reads the solved fields for the same thing D8 looks for, the bed dropping
  //steeper than fallSlopeDeg ALONG THE FLOW, now with the solver's own direction and depth.
  //
  //  - a candidate is a cell this pass shipped (owner >= 0), flowing (not sea, not lake), deeper
  //    than shipMinDepthM and carrying at least fallMinUnitQ m²/s: a 2 cm film sliding down a
  //    face is not a waterfall, and it is what an over-fed source spreads everywhere;
  //  - and its surface stands above the sea (seaLevelM, when there is one): water the solver
  //    ran down the seabed past a coast is under the sea, not falling;
  //  - candidates connect 8-way into one fall each, so a face is one plunge (D8's rule too);
  //  - the lip is the highest bed on the fall's centre line, the foot the lowest on the lip's
  //    flow line, one more cell down the flow; the mean flow is its normal; a drop under fallMinDropM (D8's waterfallMinDropM) is rapids;
  //  - discharge is the fall's total h|u| over its length along the flow, i.e. through one
  //    cross-section; under fallMinDischargeM3s it is culled;
  //  - a fall D8 already has stays D8's: one whose lip sits within an existing segment's
  //    half-width plus fallDedupeM, or with 30 % of its cells there, is dropped.
  //
  //Pure CPU over the shipped arrays (no GPU), so tests drive it directly. Returns the new falls
  //in WaterSolve's segment units (cells, normalised heights), each marked `fv: true`.
  function detectFalls(o){
    var w = o.w, h = o.h, dx = o.dx, vScale = o.vScale, P = o.P, N = w * h;
    var bedM = o.bedM, depth = o.depth, velX = o.velX, velZ = o.velZ, type = o.type, owner = o.owner;
    var tanF = Math.tan(P.fallSlopeDeg * Math.PI / 180), sea = (o.seaLevelM == null) ? -Infinity : o.seaLevelM;
    var cand = new Uint8Array(N), i, x, y;
    for(y = 0; y < h; y++) for(x = 0; x < w; x++){
      i = y * w + x;
      if(owner && owner[i] < 0) continue;
      if(!(depth[i] > P.shipMinDepthM) || type[i] === T_OCEAN || type[i] === T_LAKE) continue;
      if(!(bedM[i] + depth[i] > sea)) continue;
      var ux = velX[i], uz = velZ[i], sp = Math.sqrt(ux * ux + uz * uz);
      if(!(sp * depth[i] >= P.fallMinUnitQ)) continue;
      var xl = x > 0 ? i - 1 : i, xr = x < w - 1 ? i + 1 : i;
      var yu = y > 0 ? i - w : i, yd = y < h - 1 ? i + w : i;
      var gx = xr !== xl ? (bedM[xr] - bedM[xl]) / ((xr - xl) * dx) : 0;
      var gz = yd !== yu ? (bedM[yd] - bedM[yu]) / (((yd - yu) / w) * dx) : 0;
      if(-(gx * ux + gz * uz) / sp > tanF) cand[i] = 1;
    }

    var existing = (o.existing || []).map(function(f){
      return { ax: f.cx0, ay: f.cy0, bx: f.cx1, by: f.cy1, r: (f.widthM || 0) / (2 * dx) + P.fallDedupeM / dx };
    });
    function nearExisting(cx, cy){
      for(var k = 0; k < existing.length; k++){
        var e = existing[k], ex = e.bx - e.ax, ey = e.by - e.ay, L2 = ex * ex + ey * ey;
        var t = L2 > 0 ? ((cx - e.ax) * ex + (cy - e.ay) * ey) / L2 : 0;
        t = t < 0 ? 0 : (t > 1 ? 1 : t);
        var px = e.ax + t * ex - cx, py = e.ay + t * ey - cy;
        if(px * px + py * py <= e.r * e.r) return true;
      }
      return false;
    }
    function unitQ(c){ return depth[c] * Math.sqrt(velX[c] * velX[c] + velZ[c] * velZ[c]); }

    var seen = new Uint8Array(N), stack = [], cells = [], out = [];
    for(var s0 = 0; s0 < N; s0++){
      if(!cand[s0] || seen[s0]) continue;
      cells.length = 0; stack.length = 0; stack.push(s0); seen[s0] = 1;
      var qx = 0, qz = 0, qSum = 0;
      while(stack.length){
        i = stack.pop(); cells.push(i);
        qx += velX[i] * depth[i]; qz += velZ[i] * depth[i]; qSum += unitQ(i);
        x = i % w; y = (i - x) / w;
        for(var oy = -1; oy <= 1; oy++) for(var ox = -1; ox <= 1; ox++){
          var nx = x + ox, ny = y + oy;
          if((ox || oy) && nx >= 0 && nx < w && ny >= 0 && ny < h){
            var j = ny * w + nx;
            if(cand[j] && !seen[j]){ seen[j] = 1; stack.push(j); }
          }
        }
      }
      var ql = Math.sqrt(qx * qx + qz * qz);
      if(!(ql > 0)) continue;
      //s runs down the fall's mean flow, t across it (cells).
      var fx = qx / ql, fz = qz / ql;
      var sMin = Infinity, sMax = -Infinity, tMin = Infinity, tMax = -Infinity, tMean = 0, k;
      for(k = 0; k < cells.length; k++){
        i = cells[k]; x = i % w; y = (i - x) / w;
        var sv = x * fx + y * fz, tv = y * fx - x * fz;
        if(sv < sMin) sMin = sv; if(sv > sMax) sMax = sv;
        if(tv < tMin) tMin = tv; if(tv > tMax) tMax = tv;
        tMean += tv * unitQ(i);
      }
      tMean /= qSum;
      var dischargeM3s = qSum * dx / (sMax - sMin + 1);
      if(dischargeM3s < P.fallMinDischargeM3s) continue;
      //Lip and foot on the centre line: the cells within a quarter of the width of it.
      //The foot is the lowest bed on the LIP's flow line (within 1.5 cells of it): picked anywhere
      //in the band it could sit off to one side, and the sheet a-water hung between them ran
      //diagonally down the face.
      var band = Math.max(1, 0.25 * (tMax - tMin + 1)), top = -1, bot = -1, covered = 0;
      for(k = 0; k < cells.length; k++){
        i = cells[k]; x = i % w; y = (i - x) / w;
        if(nearExisting(x, y)) covered++;
        if(Math.abs(y * fx - x * fz - tMean) > band) continue;
        if(top < 0 || bedM[i] > bedM[top]) top = i;
      }
      if(top < 0) continue;
      var tTop = (top - top % w) / w * fx - (top % w) * fz;
      for(k = 0; k < cells.length; k++){
        i = cells[k]; x = i % w; y = (i - x) / w;
        if(Math.abs(y * fx - x * fz - tTop) > 1.5) continue;
        if(bot < 0 || bedM[i] < bedM[bot]) bot = i;
      }
      var bx0 = bot % w, by0 = (bot - bx0) / w, foot = bot;
      var fx1 = Math.round(bx0 + fx), fy1 = Math.round(by0 + fz);
      if(fx1 >= 0 && fx1 < w && fy1 >= 0 && fy1 < h && bedM[fy1 * w + fx1] < bedM[bot]) foot = fy1 * w + fx1;
      var dropM = bedM[top] - bedM[foot];
      if(dropM < P.fallMinDropM) continue;
      var tx0 = top % w, ty0 = (top - tx0) / w;
      if(nearExisting(tx0, ty0) || covered >= 0.3 * cells.length) continue;
      var cx1 = foot % w;
      out.push({ cx0: tx0, cy0: ty0, h0: bedM[top] / vScale,
                 cx1: cx1, cy1: (foot - cx1) / w, h1: bedM[foot] / vScale,
                 widthM: (tMax - tMin + 1) * dx, dischargeM3s: dischargeM3s, dropM: dropM,
                 nx: fx, ny: fz, fv: true });
    }
    return out;
  }

  //One component: build the sub-domain, run it, write it back. Returns a promise of stats.
  //`boxId` names the domain in ctx.owner, so a later domain cannot erase water this one shipped.
  function solveBox(ctx, box, comp, boxId){
    var GPU = ALand.runtime.terrain.WaterFVGPU, P = ctx.P;
    var w = ctx.w, h = ctx.h, bw = box.x1 - box.x0 + 1, bh = box.y1 - box.y0 + 1, bn = bw * bh;
    var bed = new Float64Array(bn), depth0 = new Float64Array(bn), ux0 = new Float64Array(bn), uy0 = new Float64Array(bn);
    var fixedLevel = new Float64Array(bn), still = new Uint8Array(bn);
    var x, y, i, j;
    for(y = 0; y < bh; y++) for(x = 0; x < bw; x++){
      i = (box.y0 + y) * w + (box.x0 + x); j = y * bw + x;
      bed[j] = ctx.bedM[i];
      fixedLevel[j] = NaN;
      var d = ctx.depth[i] > 0 ? ctx.depth[i] : 0;
      depth0[j] = d; ux0[j] = ctx.velX[i]; uy0[j] = ctx.velZ[i];
      if(d > 0 && ctx.type[i] === T_OCEAN && ctx.seaLevelM !== null){
        fixedLevel[j] = ctx.seaLevelM; still[j] = 1;               //the sea: held, not simulated
      }
    }
    //Deep lakes and every hand-placed lake hold at D8's level; shallow ponds are simulated.
    var frozen = 0;
    lakeBodies(ctx.d8, w, h, box).forEach(function(b){
      if(!b.user && b.maxDepth < P.lakeFreezeM) return;
      frozen++;
      for(var k = 0; k < b.cells.length; k++){
        var gi = b.cells[k], gx = gi % w, gy = (gi / w) | 0;
        if(gx < box.x0 || gx > box.x1 || gy < box.y0 || gy > box.y1) continue;
        var bj = (gy - box.y0) * bw + (gx - box.x0);
        fixedLevel[bj] = b.level; still[bj] = 1;
      }
    });

    //Sources inside this box, each spread over a disc of wet cells (see the header).
    var sources = [], srcMeta = [];
    for(var si = 0; si < ctx.sources.length; si++){
      var src = ctx.sources[si];
      var cx = Math.round(src.cx), cy = Math.round(src.cy);
      if(cx < box.x0 || cx > box.x1 || cy < box.y0 || cy > box.y1) continue;
      var q = src.discharge || 0;
      if(q <= 0) continue;
      var want = Math.max(1, Math.ceil(q * P.dtEstS / (P.sourceDhPerStepM * ctx.cellArea)));
      var cells = [], r;
      for(r = 2; r <= 40; r++){
        cells.length = 0;
        for(y = cy - r; y <= cy + r; y++) for(x = cx - r; x <= cx + r; x++){
          if(x < box.x0 || x > box.x1 || y < box.y0 || y > box.y1) continue;
          if((x - cx) * (x - cx) + (y - cy) * (y - cy) > r * r) continue;
          if(ctx.depth[y * w + x] > 0) cells.push((y - box.y0) * bw + (x - box.x0));
        }
        if(cells.length >= want) break;
      }
      if(cells.length < 4){
        cells.length = 0;
        for(y = cy - r; y <= cy + r; y++) for(x = cx - r; x <= cx + r; x++){
          if(x < box.x0 || x > box.x1 || y < box.y0 || y > box.y1) continue;
          if((x - cx) * (x - cx) + (y - cy) * (y - cy) <= r * r) cells.push((y - box.y0) * bw + (x - box.x0));
        }
      }
      for(var ci = 0; ci < cells.length; ci++) sources.push({ i: cells[ci], q: q / cells.length });
      srcMeta.push({ q: +q.toFixed(2), cells: cells.length, radius: r });
    }

    var s = GPU.create({
      w: bw, h: bh, dx: ctx.dx, bed: bed, depth0: depth0, ux0: ux0, uy0: uy0,
      edge: 'open', sources: sources, fixedLevel: fixedLevel,
      manningN: ctx.manningN, order: 2, dtInterval: P.dtInterval, renderer: ctx.renderer
    });

    var t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    var prevLvl = null, streak = 0, converged = false;
    function levels(){
      var a = new Float64Array(bn);
      for(var k = 0; k < bn; k++) a[k] = (s.depth[k] > 0.001 && !still[k]) ? bed[k] + s.depth[k] : NaN;
      return a;
    }
    function chunk(){
      GPU.runUntil(s, s.time + P.chunkT, 128);
      GPU.sync(s);
      var lv = levels(), moved = [], over = 0;
      for(var k = 0; k < bn; k++){
        if(lv[k] !== lv[k] || !prevLvl || prevLvl[k] !== prevLvl[k]) continue;
        var dd = Math.abs(lv[k] - prevLvl[k]);
        moved.push(dd);
        if(dd > 0.01) over++;
      }
      var p99 = 0;
      if(moved.length){ moved.sort(function(a, b){ return a - b; }); p99 = moved[Math.floor(moved.length * 0.99)]; }
      prevLvl = lv;
      //A steep creek always has a jump wandering a metre, so the MAX never settles; what
      //settles is the bulk (measured on hero-creek: p99 0.3-0.6 cm with ~0.5% of cells moving).
      if(s.time > 300 && p99 < 0.01 && over < Math.max(50, comp.cells * 0.01)){ if(++streak >= 2) converged = true; }
      else streak = 0;
      if(ctx.onProgress) ctx.onProgress(Math.min(0.99, s.time / P.tMax), 'shallow water');
      return converged || s.time >= P.tMax;
    }
    function loop(){
      var done;
      try { done = chunk(); }
      catch(err){ GPU.dispose(s); throw err; }
      if(done) return Promise.resolve();
      return new Promise(function(r){ setTimeout(r, 0); }).then(loop);   //let the editor breathe
    }
    return loop().then(function(){
      GPU.sync(s);
      var wetAfter = 0;
      for(y = 0; y < bh; y++) for(x = 0; x < bw; x++){
        i = (box.y0 + y) * w + (box.x0 + x); j = y * bw + x;
        //A held cell — the sea, a deep lake — is a BOUNDARY CONDITION, not something this
        //solved. Writing it back would hand D8's own numbers round a float64 trip and change
        //them in the last bits, so the sea stays byte-identical to the solve that made it.
        //A held LAKE cell gets D8's water back, in case an earlier attempt of this domain (it
        //grew) drained it.
        if(still[j]){
          if(ctx.d8.type[i] === T_LAKE && ctx.d8.depth[i] > 0){
            ctx.depth[i] = ctx.d8.depth[i]; ctx.level[i] = ctx.d8.level[i]; ctx.type[i] = T_LAKE;
            ctx.velX[i] = 0; ctx.velZ[i] = 0; ctx.energy[i] = 0;
            wetAfter++;
          }
          continue;
        }
        //Water an EARLIER domain shipped belongs to that domain: this one began with it but
        //without its inflow, so whatever this solve says there is that water draining away.
        if(ctx.owner[i] >= 0 && ctx.owner[i] !== boxId) continue;
        var hh = s.depth[j];
        //Flowing water thinner than shipMinDepthM ships DRY: a-water draws nothing under 3 cm
        //anyway, and a film the tiles call wet still reads as water to everything else (the
        //carve loop walls it, WaterReader wades in it). Lakes and the sea keep their shores.
        var floorM = (depth0[j] > 0 && (ctx.type[i] === T_LAKE || ctx.type[i] === T_OCEAN)) ? 0.001 : P.shipMinDepthM;
        if(!(hh > floorM)){
          if(ctx.depth[i] > 0 && ctx.type[i] !== T_OCEAN){          //D8 had water here; it drained
            ctx.level[i] = -1; ctx.depth[i] = 0; ctx.velX[i] = 0; ctx.velZ[i] = 0;
            ctx.energy[i] = 0; ctx.type[i] = 0;
          }
          continue;
        }
        wetAfter++;
        ctx.owner[i] = boxId;
        ctx.depth[i] = hh;
        ctx.level[i] = (bed[j] + hh) / ctx.vScale;
        var ux0 = s.ux[j], uy0 = s.uy[j];
        //"Was this a body cell?" needs D8's WET mask, not its type alone: WaterSolve writes
        //type 0 for the ocean AND for dry ground, so testing the type by itself files every
        //cell the solver newly wets — all the overbank spill — as sea. It shipped 21651 cells
        //of creek bank as ocean before this line read depth0 as well.
        var wasBody = depth0[j] > 0 && (ctx.type[i] === T_LAKE || ctx.type[i] === T_OCEAN);
        if(wasBody && P.stillBodies && Math.hypot(ux0, uy0) <= P.stillSpeedM){
          ctx.velX[i] = 0; ctx.velZ[i] = 0; ctx.energy[i] = 0;
        } else {
          var ux = ux0, uy = uy0;
          ctx.velX[i] = ux; ctx.velZ[i] = uy;
          var Fr = Math.hypot(ux, uy) / Math.sqrt(G * Math.max(hh, 1e-4));
          var e = Fr / ctx.froudeWhitewater; if(e > 1) e = 1;
          ctx.energy[i] = e;
          //D8 decides WHAT KIND of body a cell belongs to and this decides what its surface
          //does, so a moving lake cell ships its current but stays a lake: retyping it would
          //contradict map.json's `bodies`, which still describes the pond D8 found.
          if(!wasBody) ctx.type[i] = e >= ctx.whitewaterTypeAt ? T_WHITE : T_RIVER;
        }
      }
      //DID THE WATER REACH THE RIM? The box edge is an open boundary, so anything that gets
      //there pours out of the world and leaves a straight, axis-aligned cutoff where this
      //solution meets the untouched D8 one. A held cell (the sea at a coast) may sit on the rim
      //legitimately; a flowing one means the domain was drawn too small for where the water went.
      var touchedEdge = 0;
      for(y = 0; y < bh; y++) for(x = 0; x < bw; x++){
        if(x > 1 && x < bw - 2 && y > 1 && y < bh - 2) continue;
        j = y * bw + x;
        //Only water that SHIPS can draw a cutoff: thinner than shipMinDepthM it goes out dry.
        if(still[j] || !(s.depth[j] > Math.max(0.01, P.shipMinDepthM))) continue;
        touchedEdge++;
      }
      var ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
      var out = { cells: bn, box: [box.x0, box.y0, box.x1, box.y1], steps: s.steps,
                  time: +s.time.toFixed(0), ms: Math.round(ms), converged: converged,
                  wetBefore: comp.cells, wetAfter: wetAfter, frozenLakes: frozen, sources: srcMeta,
                  clipped: s.clippedTotal, touchedEdge: touchedEdge,
                  merged: comp.merged || 1 };
      GPU.dispose(s);
      return out;
    });
  }

  //The pass. `o` = { grid, w, h, geom:{spacingWorld, vScale}, solve, intents, params, renderer,
  //onProgress }. Mutates solve's arrays in place; resolves to a stats object, or null when it
  //declined (no GPU, no flowing water, the flag off).
  function refine(o){
    var GPU = ALand.runtime.terrain.WaterFVGPU;
    var flag = o.params && o.params.lbm;
    if(!flag) return Promise.resolve(null);
    if(!GPU || !GPU.available(o.renderer)){
      console.warn('[a-land] shallow-water pass skipped: no WebGL2 float render targets');
      return Promise.resolve(null);
    }
    var P = {};
    for(var k in DEF) P[k] = DEF[k];
    if(flag !== true) for(var k2 in flag) if(flag[k2] !== undefined) P[k2] = flag[k2];

    var S = o.solve, w = o.w, h = o.h, N = w * h;
    var vScale = (o.geom.vScale) || 1, dx = o.geom.spacingWorld || 1;
    var type = S.type;
    var bedM = new Float64Array(N);
    for(var i = 0; i < N; i++) bedM[i] = o.grid[i] * vScale;      //metres above the encoding floor

    //The margin is a DISTANCE, not a cell count: the same world solves at 1024 or 4096, and a
    //gap that is 4 cells wide at 1 m is 16 at 0.25 m. Expressing it in metres keeps "link a
    //creek across its waterfall" true at every resolution.
    var marginCells = Math.max(4, Math.round(P.marginM / dx));
    var cc = components(activeMask(type, S.depth, w, h), w, h, marginCells, P.minComponentCells);
    if(!cc.list.length){
      //Declining because there is nothing to solve is the one case that looks exactly like a
      //broken pass from the outside, so it says so: D8 found no flowing water and no lake,
      //which on a world with a sea means the sources never made it into the solve.
      console.log('[a-land] shallow water: nothing to solve — D8 found no river or lake cells ' +
                  '(are the water sources placed? the sea alone is not simulated)');
      return Promise.resolve(null);
    }

    var ctx = {
      w: w, h: h, dx: dx, cellArea: dx * dx, vScale: vScale, bedM: bedM,
      level: S.level, depth: S.depth, velX: S.velX, velZ: S.velZ, energy: S.energy, type: type,
      seaLevelM: (o.intents && o.intents.seaLevel != null) ? o.intents.seaLevel * vScale : null,
      sources: (o.intents && o.intents.sources) || [],
      manningN: (o.params.manningN === undefined) ? 0.035 : o.params.manningN,
      froudeWhitewater: o.params.froudeWhitewater || 1.0,
      whitewaterTypeAt: (o.params.whitewaterTypeAt === undefined) ? 0.75 : o.params.whitewaterTypeAt,
      renderer: o.renderer, onProgress: o.onProgress, P: P,
      owner: new Int32Array(N).fill(-1),    //which domain shipped each cell's water, -1 = none yet
      //D8's answer as it came in: the fields above are written back in place as domains ship.
      d8: { depth: Float32Array.from(S.depth), level: Float32Array.from(S.level), type: Uint8Array.from(type),
            velX: Float32Array.from(S.velX), velZ: Float32Array.from(S.velZ), energy: Float32Array.from(S.energy),
            bedM: bedM, body: S.body || null, bodies: S.bodies || null }
    };

    var boxes = [], skipped = [];
    cc.list.forEach(function(c){
      //The component is already the dilated one, so its bounding box carries the margin.
      var b = { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 };
      var cells = (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1);
      if(cells > P.maxCells){ skipped.push({ cells: cells, wet: c.cells }); return; }
      boxes.push({ box: b, comp: c });
    });
    mergeOverlaps(boxes, P.maxCells);
    if(skipped.length)
      console.warn('[a-land] shallow-water pass: ' + skipped.length + ' water body(s) skipped — the ' +
                   'bounding box exceeds maxCells (' + P.maxCells + '); those keep D8\'s solve. ' +
                   'Windowing large domains is milestone 4.', skipped);
    if(!boxes.length) return Promise.resolve(null);
    var orphan = ctx.sources.filter(function(src){
      return !boxes.some(function(b){
        var cx = Math.round(src.cx), cy = Math.round(src.cy);
        return cx >= b.box.x0 && cx <= b.box.x1 && cy >= b.box.y0 && cy <= b.box.y1;
      });
    });
    if(orphan.length)
      console.warn('[a-land] shallow-water pass: ' + orphan.length + ' water source(s) fall outside every ' +
                   'solved domain and deliver nothing - D8 left no water at them?', orphan);

    var stats = { boxes: [], wetBefore: 0, wetAfter: 0, skipped: skipped.length, ms: 0, grown: 0 };
    var chainIndex = 0;
    //A domain that spills to its own rim is solved again in a bigger box. The margin is drawn
    //around D8's water, and D8 cannot know how far a flow that does not fit its channel will
    //spread — on island-sholes' default 12.5 m3/s sources it goes far beyond 16 m.
    function attempt(b, tries){
      return solveBox(ctx, b.box, b.comp, b.id).then(function(r){
        var grow = Math.max(marginCells * 4, 32);
        var next = { x0: Math.max(0, b.box.x0 - grow), y0: Math.max(0, b.box.y0 - grow),
                     x1: Math.min(w - 1, b.box.x1 + grow), y1: Math.min(h - 1, b.box.y1 + grow) };
        var bigger = (next.x1 - next.x0 + 1) * (next.y1 - next.y0 + 1);
        var canGrow = bigger <= P.maxCells &&
                      (next.x0 < b.box.x0 || next.y0 < b.box.y0 || next.x1 > b.box.x1 || next.y1 > b.box.y1);
        if(r.touchedEdge > 8 && tries > 0 && canGrow){
          stats.grown++;
          return attempt({ box: next, comp: b.comp, id: b.id }, tries - 1);
        }
        if(r.touchedEdge > 8)
          console.warn('[a-land] shallow water: the flow reached the edge of its solved domain (' +
                       r.touchedEdge + ' cells) and cannot be grown further — expect a straight cutoff ' +
                       'there. The flow is far wider than its channel; lower the sources.', r.box);
        return r;
      });
    }
    function next(){
      if(chainIndex >= boxes.length) return Promise.resolve();
      var b = boxes[chainIndex]; b.id = chainIndex++;
      return attempt(b, P.growTries).then(function(r){
        stats.boxes.push(r); stats.wetBefore += r.wetBefore; stats.wetAfter += r.wetAfter; stats.ms += r.ms;
        return next();
      });
    }
    return next().then(function(){
      stats.spillRatio = stats.wetBefore ? +(stats.wetAfter / stats.wetBefore).toFixed(2) : 0;
      stats.converged = stats.boxes.every(function(b){ return b.converged; });
      //The great-flood alarm: D8's 4*sqrt(Q) ribbon is full by construction, so a solve that
      //wets several times more ground than it is either over-fed or spilling somewhere real.
      if(stats.spillRatio > P.spillWarn)
        console.warn('[a-land] shallow water wetted ' + stats.spillRatio + 'x the ground D8 predicted — ' +
                     'the flow does not fit its channel. Lower the sources or deepen the bed.');
      //Falls on water D8 never routed. Only when the caller hands D8's list in (`o.waterfalls`),
      //which it is appended to, so everything downstream (fall sites, the export) sees one list.
      stats.fallsAdded = 0;
      if(P.detectFalls && Array.isArray(o.waterfalls)){
        var added = detectFalls({ w: w, h: h, dx: dx, vScale: vScale, bedM: bedM, depth: ctx.depth,
                                  velX: ctx.velX, velZ: ctx.velZ, type: ctx.type, owner: ctx.owner, seaLevelM: ctx.seaLevelM,
                                  existing: o.waterfalls, P: P });
        for(var fi = 0; fi < added.length; fi++) o.waterfalls.push(added[fi]);
        stats.fallsAdded = added.length;
      }
      return stats;
    });
  }

  ALand.runtime.terrain.WaterFVBake = { available: available, refine: refine, detectFalls: detectFalls, DEFAULTS: DEF };
})();
