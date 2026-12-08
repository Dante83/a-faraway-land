//core/plant-skeleton — find the branches in a tree mesh, so the wind can move them.
//
//WHY THIS EXISTS. glsl/wind/wind.glsl can bend a plant beautifully as ONE cantilever and cannot
//do anything sensible with a crown, and the reason is not a missing formula. Branches have to
//move INDEPENDENTLY of each other, which needs the wind sampled per branch; and each branch has
//to move RIGIDLY, which needs one pivot and one angle shared by ALL of its vertices. A vertex
//knows only its own position, so a shader can satisfy either but never both. Three attempts at
//closing that gap in the shader are recorded in WIND.md and all three produced jello.
//
//The missing thing is TOPOLOGY: which vertices belong to which branch, where that branch
//attaches, and how long it is. That is a skeleton, and it does not have to be authored — it is
//recoverable from the mesh, offline, once per asset.
//
//THE METHOD is the geodesic level-set / Reeb graph that tree reconstruction from point clouds
//uses, and it works because of one observation: walk outward from the root along the SURFACE,
//and the set of points at a given distance is one ring while you are on the trunk and TWO rings
//the moment it forks. Connected components of a level set ARE the branches at that level.
//
//    1. weld coincident vertices (a GLB splits them for normals and UVs, and an unwelded mesh
//       has no connectivity at all — this step is not optional, it is the whole graph)
//    2. build adjacency from the triangle edges
//    3. Dijkstra from the root, giving every vertex a geodesic distance along the surface
//    4. bin by that distance; connected components within a bin are the branches at that level
//    5. link components between consecutive bins -> the tree graph
//    6. the child that continues furthest is the same branch; the others START branches, with
//       their pivot at the fork and their order one deeper
//
//Branch ORDER falls out as graph depth and THICKNESS as a component's radius, which is a
//stiffness term for free — a thinner branch turns more easily.
//
//Pure ES5, no THREE, no DOM: it takes a position array and an index array and returns typed
//arrays, so tests/test-wind runs it in Node against a synthetic tree with a known shape.

ALand.core = ALand.core || {};

(function(){

  //Welding tolerance as a fraction of the mesh's diagonal. Coincident-but-split vertices sit at
  //EXACTLY the same position, so this only has to survive float32 round-tripping; making it
  //loose enough to merge genuinely distinct vertices would fuse a branch to the trunk it passes.
  var WELD_REL = 1e-5;

  //Level-set thickness, as a fraction of the geodesic span. Too coarse and a fork is not
  //resolved until well past it; too fine and a bin can be empty or a ring can break into
  //fragments on a coarse mesh. 1/96 resolves a fork to about 1% of the plant's height.
  var BINS = 96;

  //A branch shorter than this fraction of the plant's height is not a branch, it is a bump in
  //the silhouette or a mesh artefact. Merged into its parent rather than given its own bone.
  var MIN_BRANCH_REL = 0.02;

  function _hashKey(x, y, z, inv){
    return (Math.round(x * inv) + ',' + Math.round(y * inv) + ',' + Math.round(z * inv));
  }

  //--- the graph --------------------------------------------------------------------------

  //Weld by position and build vertex adjacency from the triangles. Returns the welded positions,
  //the original->welded map, and a CSR-ish adjacency (offsets + flat neighbour list).
  function _buildGraph(positions, index, weldEps){
    var n = positions.length / 3, i;
    var inv = 1 / weldEps;
    var map = new Int32Array(n);
    var table = {}, wx = [], wy = [], wz = [], wn = 0;
    for(i = 0; i < n; i++){
      var x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
      var k = _hashKey(x, y, z, inv);
      var id = table[k];
      if(id === undefined){ id = table[k] = wn++; wx.push(x); wy.push(y); wz.push(z); }
      map[i] = id;
    }

    //Edges, de-duplicated. A triangle contributes three.
    var seen = {}, ea = [], eb = [];
    function addEdge(a, b){
      if(a === b) return;
      var k = a < b ? (a + '_' + b) : (b + '_' + a);
      if(seen[k]) return;
      seen[k] = 1; ea.push(a); eb.push(b);
    }
    var tri = index ? index.length : n;
    for(i = 0; i + 2 < tri; i += 3){
      var i0 = index ? index[i] : i, i1 = index ? index[i + 1] : i + 1, i2 = index ? index[i + 2] : i + 2;
      var a = map[i0], b = map[i1], c = map[i2];
      addEdge(a, b); addEdge(b, c); addEdge(c, a);
    }

    //CSR adjacency.
    var deg = new Int32Array(wn);
    for(i = 0; i < ea.length; i++){ deg[ea[i]]++; deg[eb[i]]++; }
    var off = new Int32Array(wn + 1);
    for(i = 0; i < wn; i++) off[i + 1] = off[i] + deg[i];
    var adj = new Int32Array(off[wn]), cur = off.slice(0, wn);
    for(i = 0; i < ea.length; i++){ adj[cur[ea[i]]++] = eb[i]; adj[cur[eb[i]]++] = ea[i]; }

    var eSum = 0;
    for(i = 0; i < ea.length; i++){
      var dx = wx[ea[i]] - wx[eb[i]], dy = wy[ea[i]] - wy[eb[i]], dz = wz[ea[i]] - wz[eb[i]];
      eSum += Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    return { count: wn, x: wx, y: wy, z: wz, map: map, off: off, adj: adj,
             edges: { a: ea, b: eb }, meanEdge: ea.length ? eSum / ea.length : 0 };
  }

  //Which connected component each vertex is in, and how many there are.
  function _connected(g){
    var n = g.count, comp = new Int32Array(n), i, j;
    for(i = 0; i < n; i++) comp[i] = -1;
    var nc = 0, stack = [];
    for(i = 0; i < n; i++){
      if(comp[i] >= 0) continue;
      comp[i] = nc; stack.length = 0; stack.push(i);
      while(stack.length){
        var v = stack.pop();
        for(j = g.off[v]; j < g.off[v + 1]; j++){
          var u = g.adj[j];
          if(comp[u] < 0){ comp[u] = nc; stack.push(u); }
        }
      }
      nc++;
    }
    return { comp: comp, count: nc };
  }

  //⚠ STITCH THE PIECES, OR A KITBASHED TREE HAS NO TOPOLOGY AT ALL.
  //
  //The method assumes one connected surface, and real assets are not. greenfield's trees are
  //kitbashed: each branch is its own tube that INTERSECTS the trunk without sharing a single
  //vertex with it. Welding by position cannot help — the surfaces overlap, they do not touch.
  //Run on those meshes unstitched, the extractor reported 432 "branches", all of them roots at
  //order 0, which is a precise description of 432 disconnected tubes and no tree at all.
  //
  //So: bridge vertices that are CLOSE but unconnected. Start at about one edge length, which
  //only joins surfaces that genuinely interpenetrate, and double until the mesh is one piece or
  //the radius stops being defensible. Growing rather than guessing matters — one radius large
  //enough for the worst asset would fuse a branch to the trunk it merely passes on a good one.
  function _stitch(g, diag){
    var cc = _connected(g);
    if(cc.count <= 1) return g;

    var r = Math.max(g.meanEdge * 1.2, diag * 1e-4), pass = 0;
    var ea = g.edges.a, eb = g.edges.b;
    while(cc.count > 1 && pass < 8 && r <= diag * 0.08){
      //Uniform grid at the search radius, so each vertex only looks at 27 cells.
      var cells = {}, i, key;
      for(i = 0; i < g.count; i++){
        key = Math.floor(g.x[i] / r) + ',' + Math.floor(g.y[i] / r) + ',' + Math.floor(g.z[i] / r);
        (cells[key] || (cells[key] = [])).push(i);
      }
      var added = 0, r2 = r * r;
      for(i = 0; i < g.count; i++){
        var gx = Math.floor(g.x[i] / r), gy = Math.floor(g.y[i] / r), gz = Math.floor(g.z[i] / r);
        var bestJ = -1, bestD = r2;
        for(var ox = -1; ox <= 1; ox++) for(var oy = -1; oy <= 1; oy++) for(var oz = -1; oz <= 1; oz++){
          var list = cells[(gx + ox) + ',' + (gy + oy) + ',' + (gz + oz)];
          if(!list) continue;
          for(var k = 0; k < list.length; k++){
            var j2 = list[k];
            if(cc.comp[j2] === cc.comp[i]) continue;
            var dx = g.x[j2] - g.x[i], dy = g.y[j2] - g.y[i], dz = g.z[j2] - g.z[i];
            var d2 = dx * dx + dy * dy + dz * dz;
            if(d2 < bestD){ bestD = d2; bestJ = j2; }
          }
        }
        //ONE bridge per vertex, to its nearest foreign neighbour. Bridging every close pair
        //would weld two parallel branches into a sheet.
        if(bestJ >= 0){ ea.push(i); eb.push(bestJ); added++; }
      }
      if(!added){ r *= 2; pass++; continue; }

      //Rebuild the adjacency with the bridges in.
      var deg = new Int32Array(g.count);
      for(i = 0; i < ea.length; i++){ deg[ea[i]]++; deg[eb[i]]++; }
      var off = new Int32Array(g.count + 1);
      for(i = 0; i < g.count; i++) off[i + 1] = off[i] + deg[i];
      var adj = new Int32Array(off[g.count]), cur = off.slice(0, g.count);
      for(i = 0; i < ea.length; i++){ adj[cur[ea[i]]++] = eb[i]; adj[cur[eb[i]]++] = ea[i]; }
      g.off = off; g.adj = adj;

      cc = _connected(g);
      r *= 2; pass++;
    }
    g.pieces = cc.count;
    return g;
  }

  //Dijkstra along the surface. A binary heap rather than a sort, because a tree mesh is tens of
  //thousands of vertices and this runs when someone ticks a checkbox.
  //⚠ MULTI-SOURCE, seeded from the whole BASE CROSS-SECTION rather than from one vertex, and
  //that is not a refinement. From a single root the distance field on a tube is dominated near
  //the root by how far AROUND you have to walk — half a circumference — so the level sets come
  //out as spirals rather than rings and every fork test is nonsense. Seeded from the entire base
  //ring, the distance is axial from the start and a level set is a ring, which is the whole
  //premise of the method.
  function _geodesic(g, roots){
    var n = g.count, dist = new Float64Array(n), i;
    for(i = 0; i < n; i++) dist[i] = Infinity;
    var heap = [], hd = [], done = new Uint8Array(n);
    for(i = 0; i < roots.length; i++){ dist[roots[i]] = 0; heap.push(roots[i]); hd.push(0); }

    function push(v, d){
      heap.push(v); hd.push(d);
      var c = heap.length - 1;
      while(c > 0){
        var p = (c - 1) >> 1;
        if(hd[p] <= hd[c]) break;
        var tv = heap[p]; heap[p] = heap[c]; heap[c] = tv;
        var td = hd[p]; hd[p] = hd[c]; hd[c] = td;
        c = p;
      }
    }
    function pop(){
      var top = heap[0], last = heap.pop(), ld = hd.pop();
      if(heap.length){
        heap[0] = last; hd[0] = ld;
        var c = 0;
        for(;;){
          var l = c * 2 + 1, r = l + 1, m = c;
          if(l < heap.length && hd[l] < hd[m]) m = l;
          if(r < heap.length && hd[r] < hd[m]) m = r;
          if(m === c) break;
          var tv = heap[m]; heap[m] = heap[c]; heap[c] = tv;
          var td = hd[m]; hd[m] = hd[c]; hd[c] = td;
          c = m;
        }
      }
      return top;
    }

    while(heap.length){
      var v = pop();
      if(done[v]) continue;
      done[v] = 1;
      var dv = dist[v];
      for(i = g.off[v]; i < g.off[v + 1]; i++){
        var u = g.adj[i];
        if(done[u]) continue;
        var dx = g.x[u] - g.x[v], dy = g.y[u] - g.y[v], dz = g.z[u] - g.z[v];
        var nd = dv + Math.sqrt(dx * dx + dy * dy + dz * dz);
        if(nd < dist[u]){ dist[u] = nd; push(u, nd); }
      }
    }
    //An unreachable vertex (a detached leaf card, a separate trunk) gets the root's distance so
    //it is treated as part of the base rather than left at Infinity and poisoning the binning.
    for(i = 0; i < n; i++) if(!isFinite(dist[i])) dist[i] = 0;
    return dist;
  }

  //--- the level sets ---------------------------------------------------------------------

  //Connected components WITHIN each bin, linked to the components of the bin below. This is the
  //step that finds forks: while the surface is one tube each bin holds one component, and the
  //bin where it becomes two is where a branch leaves.
  function _components(g, dist, binW){
    var n = g.count, i, j;
    var bin = new Int32Array(n), maxBin = 0;
    for(i = 0; i < n; i++){
      bin[i] = Math.floor(dist[i] / binW);
      if(bin[i] > maxBin) maxBin = bin[i];
    }

    //Union-find restricted to edges whose ends share a bin.
    var parent = new Int32Array(n);
    for(i = 0; i < n; i++) parent[i] = i;
    function find(a){ while(parent[a] !== a){ parent[a] = parent[parent[a]]; a = parent[a]; } return a; }
    function union(a, b){ a = find(a); b = find(b); if(a !== b) parent[b] = a; }
    for(i = 0; i < n; i++)
      for(j = g.off[i]; j < g.off[i + 1]; j++){
        var u = g.adj[j];
        if(bin[i] === bin[u]) union(i, u);
      }

    //Number the components and gather what each one needs.
    var compOf = new Int32Array(n), ids = {}, comps = [];
    for(i = 0; i < n; i++){
      var r = find(i), id = ids[r];
      if(id === undefined){
        id = ids[r] = comps.length;
        comps.push({ bin: bin[i], n: 0, cx: 0, cy: 0, cz: 0, dMin: Infinity, dMax: -Infinity,
                     parent: -1, children: [], branch: -1, order: 0, tip: 0 });
      }
      compOf[i] = id;
      var c = comps[id];
      c.n++; c.cx += g.x[i]; c.cy += g.y[i]; c.cz += g.z[i];
      if(dist[i] < c.dMin) c.dMin = dist[i];
      if(dist[i] > c.dMax) c.dMax = dist[i];
    }
    for(i = 0; i < comps.length; i++){
      var cc = comps[i];
      cc.cx /= cc.n; cc.cy /= cc.n; cc.cz /= cc.n;
      //A ring's radius stands in for the branch's thickness — a stiffness term for free.
      cc.radius = 0; cc.rMean = 0;
    }
    for(i = 0; i < n; i++){
      var c2 = comps[compOf[i]];
      var dx = g.x[i] - c2.cx, dy = g.y[i] - c2.cy, dz = g.z[i] - c2.cz;
      var rr = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if(rr > c2.radius) c2.radius = rr;
      c2.rMean += rr / c2.n;               //the typical girth (withBranches); one stray vertex moves .radius
    }

    //Link each component to the LOWEST-binned component it touches. Requiring exactly bin-1 is
    //the obvious form and it breaks on any mesh whose edges are longer than a bin: neighbouring
    //rings then land several bins apart, nothing links to anything, and every component comes
    //back a root. Taking any lower neighbour is robust to whatever tessellation an asset has.
    var bestParent = new Int32Array(comps.length);
    for(i = 0; i < comps.length; i++) bestParent[i] = -1;
    for(i = 0; i < n; i++)
      for(j = g.off[i]; j < g.off[i + 1]; j++){
        var v = g.adj[j];
        if(bin[v] < bin[i]){
          var ci = compOf[i], cv = compOf[v];
          if(bestParent[ci] < 0 || comps[cv].bin > comps[bestParent[ci]].bin) bestParent[ci] = cv;
        }
      }
    for(i = 0; i < comps.length; i++)
      if(bestParent[i] >= 0){ comps[i].parent = bestParent[i]; comps[bestParent[i]].children.push(i); }
    return { comps: comps, compOf: compOf, maxBin: maxBin };
  }

  //--- branches ---------------------------------------------------------------------------

  //Walk the component graph outward. The child that is THICKEST continues its parent's branch —
  //that is what makes the trunk the trunk, rather than whichever fork happens to be numbered
  //first. Every other child starts a branch, pivoting where it left.
  //
  //⚠ THICKEST, NOT LONGEST, and the difference is not academic. The obvious criterion is "the
  //child that reaches furthest", and on the first synthetic tree it declared a side branch to be
  //the trunk: a limb leaving at 6 m and running out to 3.9 m has a larger GEODESIC reach than
  //the remaining 4 m of trunk above it, and if it carries a sub-branch it wins by more. Girth
  //does not have that problem — a trunk is thicker than anything growing out of it, all the way
  //up — and it is also the physical quantity, since a thicker limb is the stiffer one.
  //Reach breaks the tie when two children are equally thick, which is a real fork.
  //`girth` (opt-in, the collision centrelines) names the thickness measure and turns on a straightness
  //tie-break: the wind keeps .radius and reach exactly as they were.
  function _branches(comps, roots, minLen, girth){
    var i, k;
    //Longest geodesic reachable through each component, computed leaves-inward.
    var orderList = [], stack = roots.slice();
    while(stack.length){
      var c = stack.pop();
      orderList.push(c);
      for(k = 0; k < comps[c].children.length; k++) stack.push(comps[c].children[k]);
    }
    for(i = orderList.length - 1; i >= 0; i--){
      var ci = orderList[i], cc = comps[ci];
      cc.tip = cc.dMax; cc.mass = cc.n;
      for(k = 0; k < cc.children.length; k++){
        if(comps[cc.children[k]].tip > cc.tip) cc.tip = comps[cc.children[k]].tip;
        cc.mass += comps[cc.children[k]].mass;     //everything this ring holds up (withBranches' walk)
      }
    }

    var branches = [];
    function newBranch(compIdx, parentBranch, order){
      var c = comps[compIdx];
      branches.push({ pivotX: c.cx, pivotY: c.cy, pivotZ: c.cz, base: c.dMin,
                      tip: c.tip, parent: parentBranch, order: order, radius: c.radius });
      return branches.length - 1;
    }

    for(i = 0; i < roots.length; i++){
      comps[roots[i]].branch = newBranch(roots[i], -1, 0);
      comps[roots[i]].order = 0;
    }
    //Breadth-first so a parent's branch id always exists before its children ask for it.
    var queue = roots.slice(), qi = 0;
    while(qi < queue.length){
      var pi = queue[qi++], pc = comps[pi];
      var kids = pc.children;
      var best = -1, bestR = -Infinity, bestTip = -Infinity;
      if(girth && kids.length > 1){
        //THE TRUNK GOES ON where MOST OF THE PLANT IS CARRIED (the pipe model: a limb's girth follows
        //what it holds up). One ring's girth is not enough: right at a split the way on can be a
        //sliver (agarwood: radius 0 at the fork) and a side limb wins. Straightness breaks near-ties:
        //score = mass × (0.75 + 0.25·cos(turn)).
        var gp = pc.parent >= 0 ? comps[pc.parent] : null, dx0 = 0, dy0 = 1, dz0 = 0;
        if(gp){ dx0 = pc.cx - gp.cx; dy0 = pc.cy - gp.cy; dz0 = pc.cz - gp.cz; }
        var l0 = Math.sqrt(dx0 * dx0 + dy0 * dy0 + dz0 * dz0) || 1;
        for(k = 0; k < kids.length; k++){
          var kc0 = comps[kids[k]], ex = kc0.cx - pc.cx, ey = kc0.cy - pc.cy, ez = kc0.cz - pc.cz;
          var el = Math.sqrt(ex * ex + ey * ey + ez * ez) || 1, cosA = (ex * dx0 + ey * dy0 + ez * dz0) / (el * l0);
          var sc = kc0.mass * (0.75 + 0.25 * Math.max(0, cosA));
          if(sc > bestR + 1e-9 || (Math.abs(sc - bestR) <= 1e-9 && kc0.tip > bestTip)){ bestR = sc; bestTip = kc0.tip; best = kids[k]; }
        }
      } else
      for(k = 0; k < kids.length; k++){
        var kr = comps[kids[k]].radius, kt = comps[kids[k]].tip;
        if(kr > bestR + 1e-9 || (Math.abs(kr - bestR) <= 1e-9 && kt > bestTip)){
          bestR = kr; bestTip = kt; best = kids[k];
        }
      }
      for(k = 0; k < kids.length; k++){
        var kid = kids[k], kc = comps[kid];
        if(kid === best){
          //Same branch, carried on.
          kc.branch = pc.branch; kc.order = pc.order;
        } else if(kc.tip - kc.dMin < minLen){
          //Too short to be a branch — a bump, or a mesh artefact. Absorbed by its parent, which
          //keeps a stray two-triangle spur from getting its own bone and its own wind.
          kc.branch = pc.branch; kc.order = pc.order;
        } else {
          kc.branch = newBranch(kid, pc.branch, pc.order + 1);
          kc.order = pc.order + 1;
        }
        queue.push(kid);
      }
    }
    return branches;
  }

  //--- the public call ---------------------------------------------------------------------

  //`positions` is a flat xyz array in the GEOMETRY'S OWN space, `index` its triangle indices
  //(null for a non-indexed mesh). `up` is which way is up IN THAT SPACE — the caller knows it,
  //because ObjectInstancer folds the upAxis correction into the instance matrix rather than into
  //the geometry, so a raw FBX mesh's up is very much not +Y.
  //
  //Returns two per-vertex vec4 arrays, laid out as the shader reads them:
  //
  //    seg0 = (length, pivotX, pivotY, pivotZ)   this vertex's own branch
  //    seg1 = (length, pivotX, pivotY, pivotZ)   the branch that carries it
  //
  //⚠ LENGTH IS IN .x, NOT .w, AND THAT IS LOAD-BEARING. An unbound vertex attribute reads as the
  //generic default (0,0,0,1) — the trap aAlandConformP documents — so with the length in .w every
  //mesh WITHOUT a skeleton would claim a 1-unit branch pivoted at the origin and wave its whole
  //self about. In .x the default is 0, which means "no branch", which is the safe answer.
  //
  //Trunk vertices get seg0 length 0 deliberately: the trunk is not a branch, it is the thing the
  //shader already bends about the plant's base, and giving it a second pivot would double it.
  function extract(positions, index, opts){
    opts = opts || {};
    var up = opts.up || [0, 1, 0];
    var n = positions.length / 3, i;
    var seg0 = new Float32Array(n * 4), seg1 = new Float32Array(n * 4);
    if(n < 4) return { seg0: seg0, seg1: seg1, branches: 0, welded: 0, maxOrder: 0 };

    //Mesh diagonal, for the weld tolerance and the minimum branch length.
    var mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
    for(i = 0; i < n; i++){
      var x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
      if(x < mnx) mnx = x; if(x > mxx) mxx = x;
      if(y < mny) mny = y; if(y > mxy) mxy = y;
      if(z < mnz) mnz = z; if(z > mxz) mxz = z;
    }
    var diag = Math.sqrt((mxx - mnx) * (mxx - mnx) + (mxy - mny) * (mxy - mny) + (mxz - mnz) * (mxz - mnz));
    if(!(diag > 0)) return { seg0: seg0, seg1: seg1, branches: 0, welded: 0, maxOrder: 0 };

    var g = _buildGraph(positions, index, Math.max(diag * WELD_REL, 1e-7));
    _stitch(g, diag);

    //THE ROOT SET is the whole base cross-section — every vertex within a thin slab of the
    //lowest point along `up` — not the single lowest vertex. See _geodesic: one seed on a tube
    //makes the level sets spiral instead of ring.
    var lowest = Infinity, hi = -Infinity, d;
    for(i = 0; i < g.count; i++){
      d = g.x[i] * up[0] + g.y[i] * up[1] + g.z[i] * up[2];
      if(d < lowest) lowest = d;
      if(d > hi) hi = d;
    }
    var slab = Math.max((hi - lowest) * 0.02, diag * 1e-4);
    var roots = [];
    for(i = 0; i < g.count; i++){
      d = g.x[i] * up[0] + g.y[i] * up[1] + g.z[i] * up[2];
      if(d <= lowest + slab) roots.push(i);
    }
    if(!roots.length) roots = [0];

    var dist = _geodesic(g, roots);
    var span = 0;
    for(i = 0; i < g.count; i++) if(dist[i] > span) span = dist[i];
    if(!(span > 0)) return { seg0: seg0, seg1: seg1, branches: 0, welded: g.count, maxOrder: 0 };

    //BIN WIDTH must be at least the mesh's own edge length, or a single ring straddles several
    //bins, fragments into pieces, and the component graph becomes noise. The level-set target
    //is a resolution ceiling, not a promise.
    var binW = Math.max(span / BINS, (g.meanEdge || span / BINS) * 1.25);

    var cs = _components(g, dist, binW);
    var croots = [];
    for(i = 0; i < cs.comps.length; i++) if(cs.comps[i].parent < 0) croots.push(i);
    var branches = _branches(cs.comps, croots, diag * MIN_BRANCH_REL);

    //Per ORIGINAL vertex, through the weld map.
    var maxOrder = 0;
    for(i = 0; i < n; i++){
      var comp = cs.comps[cs.compOf[g.map[i]]];
      var b = branches[comp.branch];
      if(!b) continue;
      if(b.order > maxOrder) maxOrder = b.order;
      var o = i * 4;
      if(b.order > 0){
        //Its own branch: the length is how far it reaches PAST its pivot, which is the lever the
        //wind turns it on.
        seg0[o] = b.tip - b.base;
        seg0[o + 1] = b.pivotX; seg0[o + 2] = b.pivotY; seg0[o + 3] = b.pivotZ;
        var p = b.parent >= 0 ? branches[b.parent] : null;
        if(p && p.order > 0){
          seg1[o] = p.tip - p.base;
          seg1[o + 1] = p.pivotX; seg1[o + 2] = p.pivotY; seg1[o + 3] = p.pivotZ;
        }
      }
      //order 0 leaves both at zero — the trunk, handled by the plant-wide bend.
    }

    var res = { seg0: seg0, seg1: seg1, branches: branches.length, welded: g.count,
                maxOrder: maxOrder, span: span, pieces: g.pieces || 1 };
    //BRANCH CENTRELINES, opt-in (the Collision tab's Generate → Branches; the wind never asks, so its
    //output and memory are unchanged). Each branch's level-set rings in bin order: their centroids
    //trace its centreline and their radii its girth. Where a bin holds more than one ring of the same
    //branch (a spur absorbed by MIN_BRANCH_REL), the biggest ring speaks for the bin.
    if(opts.withBranches){
      //Re-walked for the centrelines with the typical girth and the straightness rule (the wind's
      //arrays above are already written, so this changes nothing of theirs).
      branches = _branches(cs.comps, croots, diag * MIN_BRANCH_REL, 'rMean');
      var per = branches.map(function(b){ return { order: b.order, parent: b.parent, bins: {} }; });
      for(i = 0; i < cs.comps.length; i++){
        var cp = cs.comps[i], pb = per[cp.branch];
        if(!pb) continue;
        var cur = pb.bins[cp.bin];
        if(!cur || cp.n > cur.n) pb.bins[cp.bin] = cp;
      }
      //...and which branch / level-set bin every ORIGINAL vertex fell in (the hull fit gathers a
      //branch's own bark by these, so it follows the mesh, not a centreline).
      var vBranch = new Int32Array(n), vBin = new Int32Array(n);
      for(i = 0; i < n; i++){ var vc = cs.comps[cs.compOf[g.map[i]]]; vBranch[i] = vc.branch; vBin[i] = vc.bin; }
      res.vBranch = vBranch; res.vBin = vBin;
      res.branchList = per.map(function(pb){
        var keys = Object.keys(pb.bins).map(Number).sort(function(a, b){ return a - b; });
        return { order: pb.order, parent: pb.parent,
                 pts: keys.map(function(k){ var c = pb.bins[k]; return [c.cx, c.cy, c.cz]; }),
                 r: keys.map(function(k){ return pb.bins[k].rMean; }) };
      });
    }
    return res;
  }

  ALand.core.PlantSkeleton = {
    extract: extract,
    BINS: BINS,
    WELD_REL: WELD_REL,
    MIN_BRANCH_REL: MIN_BRANCH_REL
  };

})();
