//WaterFVReference — CPU reference for the finite-volume shallow-water river solver.
//
//WHY FINITE VOLUME AND NOT THE LBM. The lattice-Boltzmann reference (WaterLBMReference.js)
//passes every idealised test but went unstable on hero-creek's real terrain: in thin, fast
//water on a sloping bank its equilibrium populations go negative, and nothing in the method
//keeps depth positive (WATER-LBM.md, "Real-terrain check"). Dante chose (2026-09-18) to move
//the core to the scheme real-DEM flood models use, which is positivity-preserving and
//well-balanced BY CONSTRUCTION. Same fields out (depth, velocity), same boundaries, same
//tests, and the same GPU shape: one explicit update per cell from its four neighbours.
//
//THE METHOD: first-order Godunov-type finite volume on the cell grid, unsplit, with
//  - HYDROSTATIC RECONSTRUCTION (Audusse, Bouchut, Bristeau, Klein & Perthame 2004): at each
//    face, b* = max(b_L, b_R) and h*_L = max(0, eta_L - b*), h*_R = max(0, eta_R - b*). The
//    flux uses the h* states, and each side adds g/2 (h^2 - h*^2) to its momentum flux. At
//    rest (eta constant) the face flux becomes exactly g h_i^2 / 2 on both faces of cell i,
//    so still water stays EXACTLY still; and a face whose reconstructed depth is zero carries
//    no flux, which is how a dry bank above the water stops it (no bounce-back rules).
//  - HLL flux (Harten, Lax & van Leer), with Einfeldt wave speeds. Positivity-preserving
//    with the reconstruction under the CFL condition below.
//  - Manning friction applied semi-implicitly after the flux update:
//    hu /= 1 + dt g n^2 |u| / h^(4/3). Stable for any depth.
//  - Time step from the CFL condition, dt = CFL * dx / max(|u| + sqrt(g h)) per axis summed
//    (unsplit 2D): CFL 0.45 keeps the depth positive.
//
//VELOCITY in thin cells is desingularized (Kurganov & Petrova 2007):
//  u = sqrt2 h (hu) / sqrt(h^4 + max(h^4, eps^4)), eps = hMin.
//
//UNITS: SI. PURE COMPUTE: typed arrays in and out, no DOM, no Three. The API matches
//WaterLBMReference so the tests and harnesses run on either.

ALand.runtime = ALand.runtime || {};
ALand.runtime.terrain = ALand.runtime.terrain || {};

(function(){
  var G = 9.81;

  //opts (the same names as WaterLBMReference where they mean the same thing):
  //  w, h, dx, bed, depth0, ux0, uy0, manningN (0.035), hDry (1e-3), hMin (0.01),
  //  edge 'wall' (free-slip) | 'open' (zero-gradient) | 'periodic', accelX, accelY,
  //  fixedLevel, sources [{i, q}], sinks [{i}],
  //  inlets [{i, h, ux, uy}] (state held) or [{i, q, dirX, dirY, next}] (discharge: flux
  //  imposed, depth taken from cell `next`), order (2; 1 = first order), cfl (0.3 at order 2,
  //  0.45 at order 1), dtMax (1 s).
  //  (`e`, `tau`, `hMax`, `uMax` are LBM parameters and are ignored.)
  function create(opts){
    var w = opts.w, hN = opts.h, N = w * hN;
    var s = {
      w: w, h: hN, N: N, dx: opts.dx || 1, g: opts.g || G,
      manningN: (opts.manningN === undefined) ? 0.035 : opts.manningN,
      hDry: opts.hDry || 1e-3, hMin: opts.hMin || 0.01,
      edge: opts.edge || 'wall', accelX: opts.accelX || 0, accelY: opts.accelY || 0,
      bed: opts.bed, fixedLevel: opts.fixedLevel || null,
      sources: opts.sources || [], sinks: opts.sinks || [], inlets: opts.inlets || [],
      order: opts.order || 2,
      cfl: opts.cfl || ((opts.order || 2) === 2 ? 0.3 : 0.45), dtMax: opts.dtMax || 1.0,
      hh: new Float64Array(N), hu: new Float64Array(N), hv: new Float64Array(N),
      depth: new Float64Array(N), ux: new Float64Array(N), uy: new Float64Array(N),
      //face fluxes: x faces (w+1 per row), y faces (h+1 per column); L and R sides differ
      fxL: null, fxR: null, fyL: null, fyR: null,
      time: 0, steps: 0, dt: 0, sinkOut: 0, sourceIn: 0, _sinkOutByCell: {}
    };
    var arr = function(v, i){ return (v && v.length !== undefined) ? v[i] : (v || 0); };
    for(var i = 0; i < N; i++){
      var d = Math.max(0, arr(opts.depth0, i));
      s.hh[i] = d; s.hu[i] = d * arr(opts.ux0, i); s.hv[i] = d * arr(opts.uy0, i);
    }
    var nx = (w + 1) * hN, ny = w * (hN + 1);
    s.fxL = [new Float64Array(nx), new Float64Array(nx), new Float64Array(nx)];
    s.fxR = [new Float64Array(nx), new Float64Array(nx), new Float64Array(nx)];
    s.fyL = [new Float64Array(ny), new Float64Array(ny), new Float64Array(ny)];
    s.fyR = [new Float64Array(ny), new Float64Array(ny), new Float64Array(ny)];
    macroscopic(s);
    return s;
  }

  function velocity(s, h, m){
    if(h < s.hDry) return 0;
    var h4 = h * h * h * h, e4 = Math.pow(s.hMin, 4);
    return Math.SQRT2 * h * m / Math.sqrt(h4 + Math.max(h4, e4));
  }

  function macroscopic(s){
    for(var i = 0; i < s.N; i++){
      var h = s.hh[i];
      s.depth[i] = h;
      s.ux[i] = velocity(s, h, s.hu[i]);
      s.uy[i] = velocity(s, h, s.hv[i]);
    }
  }

  //HLL flux for the x-normal direction on reconstructed states (h, un = normal velocity,
  //ut = tangential). out = [mass, normal momentum, tangential momentum].
  var _hll = [0, 0, 0];
  function hll(g, hL, unL, utL, hR, unR, utR){
    if(hL <= 0 && hR <= 0){ _hll[0] = 0; _hll[1] = 0; _hll[2] = 0; return _hll; }
    var cL = Math.sqrt(g * hL), cR = Math.sqrt(g * hR);
    //Einfeldt speeds with the Roe average, which cover dry states correctly.
    var sqL = Math.sqrt(hL), sqR = Math.sqrt(hR);
    var uRoe = (sqL + sqR) > 0 ? (sqL * unL + sqR * unR) / (sqL + sqR) : 0;
    var cRoe = Math.sqrt(0.5 * g * (hL + hR));
    var sL = hL > 0 ? Math.min(unL - cL, uRoe - cRoe) : unR - 2 * cR;
    var sR = hR > 0 ? Math.max(unR + cR, uRoe + cRoe) : unL + 2 * cL;
    var fL0 = hL * unL, fL1 = hL * unL * unL + 0.5 * g * hL * hL, fL2 = hL * unL * utL;
    var fR0 = hR * unR, fR1 = hR * unR * unR + 0.5 * g * hR * hR, fR2 = hR * unR * utR;
    if(sL >= 0){ _hll[0] = fL0; _hll[1] = fL1; _hll[2] = fL2; return _hll; }
    if(sR <= 0){ _hll[0] = fR0; _hll[1] = fR1; _hll[2] = fR2; return _hll; }
    var inv = 1 / (sR - sL);
    _hll[0] = (sR * fL0 - sL * fR0 + sL * sR * (hR - hL)) * inv;
    _hll[1] = (sR * fL1 - sL * fR1 + sL * sR * (hR * unR - hL * unL)) * inv;
    _hll[2] = (sR * fL2 - sL * fR2 + sL * sR * (hR * utR - hL * utL)) * inv;
    return _hll;
  }

  //Ghost state across the domain edge. Returns [h, b, un, ut] for the outside cell, given the
  //inside cell's (h, b, un, ut) and whether the outside is on the + side.
  function ghost(s, h, b, un, ut){
    if(s.edge === 'wall') return [h, b, -un, ut];     //free-slip mirror
    return [h, b, un, ut];                              //'open': zero-gradient
  }

  //Face between L and R along an axis: hydrostatic reconstruction + HLL. Writes the flux
  //seen by the LEFT cell into oL and by the RIGHT cell into oR (they differ by the g/2
  //(h^2 - h*^2) corrections), components [mass, normal, tangential].
  function face(s, hL, bL, unL, utL, hR, bR, unR, utR, oL, oR, k){
    var g = s.g;
    var bS = Math.max(bL, bR);
    var hLs = Math.max(0, hL + bL - bS), hRs = Math.max(0, hR + bR - bS);
    var F = hll(g, hLs, unL, utL, hRs, unR, utR);
    oL[0][k] = F[0]; oL[1][k] = F[1] + 0.5 * g * (hL * hL - hLs * hLs); oL[2][k] = F[2];
    oR[0][k] = F[0]; oR[1][k] = F[1] + 0.5 * g * (hR * hR - hRs * hRs); oR[2][k] = F[2];
  }

  //minmod limiter
  function mm(a, b){ return (a * b <= 0) ? 0 : (Math.abs(a) < Math.abs(b) ? a : b); }

  //The spatial operator: dU/dt for state (H, HU, HV) into (rH, rU, rV). order 1 or 2.
  //ORDER 2 (Audusse et al. 2004, section 3): MUSCL reconstruction with minmod on h, eta = h+b,
  //u and v, the face bed b = eta - h, hydrostatic reconstruction at the reconstructed faces,
  //and the centred source -g (h_w+ + h_e-)/2 (b_e- - b_w+)/dx that keeps rest exact. Cells
  //next to a dry cell keep zero slopes (first order there), which is where reconstruction
  //overshoots into negative depth.
  function rhs(s, H, HU, HV, rH, rU, rV){
    var w = s.w, hN = s.h, N = s.N, dx = s.dx, g = s.g, bed = s.bed, order = s.order;
    var U = s._u || (s._u = new Float64Array(N)), V = s._v || (s._v = new Float64Array(N));
    for(var i = 0; i < N; i++){ U[i] = velocity(s, H[i], HU[i]); V[i] = velocity(s, H[i], HV[i]); }
    //Face-reconstructed values per cell: west/east (x) and south/north (y) sides.
    var R = s._rec;
    if(!R){ R = s._rec = {}; ['hW','hE','hS','hN','bW','bE','bS','bN','uW','uE','uS','uN','vW','vE','vS','vN'].forEach(function(k){ R[k] = new Float64Array(N); }); }
    for(var y = 0; y < hN; y++){
      for(var x = 0; x < w; x++){
        i = y * w + x;
        var h = H[i], b = bed[i], eta = h + b, u = U[i], v = V[i];
        var sxh = 0, sxe = 0, sxu = 0, sxv = 0, syh = 0, sye = 0, syu = 0, syv = 0;
        if(order === 2 && h >= s.hDry){
          var il = x > 0 ? i - 1 : (s.edge === 'periodic' ? i + w - 1 : -1);
          var ir = x < w - 1 ? i + 1 : (s.edge === 'periodic' ? i - w + 1 : -1);
          var ib = y > 0 ? i - w : (s.edge === 'periodic' ? i + (hN - 1) * w : -1);
          var it = y < hN - 1 ? i + w : (s.edge === 'periodic' ? i - (hN - 1) * w : -1);
          if(il >= 0 && ir >= 0 && H[il] >= s.hDry && H[ir] >= s.hDry){
            sxh = mm(h - H[il], H[ir] - h); sxe = mm(eta - H[il] - bed[il], H[ir] + bed[ir] - eta);
            sxu = mm(u - U[il], U[ir] - u); sxv = mm(v - V[il], V[ir] - v);
            if(h - 0.5 * Math.abs(sxh) < 0) sxh = 0;
          }
          if(ib >= 0 && it >= 0 && H[ib] >= s.hDry && H[it] >= s.hDry){
            syh = mm(h - H[ib], H[it] - h); sye = mm(eta - H[ib] - bed[ib], H[it] + bed[it] - eta);
            syu = mm(u - U[ib], U[it] - u); syv = mm(v - V[ib], V[it] - v);
            if(h - 0.5 * Math.abs(syh) < 0) syh = 0;
          }
        }
        R.hW[i] = h - 0.5 * sxh; R.hE[i] = h + 0.5 * sxh; R.hS[i] = h - 0.5 * syh; R.hN[i] = h + 0.5 * syh;
        R.bW[i] = (eta - 0.5 * sxe) - R.hW[i]; R.bE[i] = (eta + 0.5 * sxe) - R.hE[i];
        R.bS[i] = (eta - 0.5 * sye) - R.hS[i]; R.bN[i] = (eta + 0.5 * sye) - R.hN[i];
        R.uW[i] = u - 0.5 * sxu; R.uE[i] = u + 0.5 * sxu; R.uS[i] = u - 0.5 * syu; R.uN[i] = u + 0.5 * syu;
        R.vW[i] = v - 0.5 * sxv; R.vE[i] = v + 0.5 * sxv; R.vS[i] = v - 0.5 * syv; R.vN[i] = v + 0.5 * syv;
      }
    }
    var fxL = s.fxL, fxR = s.fxR, fyL = s.fyL, fyR = s.fyR, gs, L, Rr;
    for(y = 0; y < hN; y++){
      for(var xf = 0; xf <= w; xf++){
        var k = y * (w + 1) + xf, li = xf - 1, ri = xf;
        if(li < 0 && s.edge !== 'periodic'){ Rr = y * w + ri; gs = ghost(s, R.hW[Rr], R.bW[Rr], R.uW[Rr], R.vW[Rr]);
          face(s, gs[0], gs[1], gs[2], gs[3], R.hW[Rr], R.bW[Rr], R.uW[Rr], R.vW[Rr], fxL, fxR, k); continue; }
        if(ri >= w && s.edge !== 'periodic'){ L = y * w + li; gs = ghost(s, R.hE[L], R.bE[L], R.uE[L], R.vE[L]);
          face(s, R.hE[L], R.bE[L], R.uE[L], R.vE[L], gs[0], gs[1], gs[2], gs[3], fxL, fxR, k); continue; }
        if(li < 0) li = w - 1; if(ri >= w) ri = 0;
        L = y * w + li; Rr = y * w + ri;
        face(s, R.hE[L], R.bE[L], R.uE[L], R.vE[L], R.hW[Rr], R.bW[Rr], R.uW[Rr], R.vW[Rr], fxL, fxR, k);
      }
    }
    for(var yf = 0; yf <= hN; yf++){
      for(x = 0; x < w; x++){
        var ky = yf * w + x, bi = yf - 1, ti = yf, B, T;
        if(bi < 0 && s.edge !== 'periodic'){ T = ti * w + x; gs = ghost(s, R.hS[T], R.bS[T], R.vS[T], R.uS[T]);
          face(s, gs[0], gs[1], gs[2], gs[3], R.hS[T], R.bS[T], R.vS[T], R.uS[T], fyL, fyR, ky); continue; }
        if(ti >= hN && s.edge !== 'periodic'){ B = bi * w + x; gs = ghost(s, R.hN[B], R.bN[B], R.vN[B], R.uN[B]);
          face(s, R.hN[B], R.bN[B], R.vN[B], R.uN[B], gs[0], gs[1], gs[2], gs[3], fyL, fyR, ky); continue; }
        if(bi < 0) bi = hN - 1; if(ti >= hN) ti = 0;
        B = bi * w + x; T = ti * w + x;
        face(s, R.hN[B], R.bN[B], R.vN[B], R.uN[B], R.hS[T], R.bS[T], R.vS[T], R.uS[T], fyL, fyR, ky);
      }
    }
    var inv = 1 / dx;
    for(y = 0; y < hN; y++){
      for(x = 0; x < w; x++){
        i = y * w + x;
        var kw = y * (w + 1) + x, ke = kw + 1, ks = y * w + x, kn = ks + w;
        //Centred bed source (zero at first order: face beds equal the cell bed there).
        var srcX = -g * 0.5 * (R.hW[i] + R.hE[i]) * (R.bE[i] - R.bW[i]);
        var srcY = -g * 0.5 * (R.hS[i] + R.hN[i]) * (R.bN[i] - R.bS[i]);
        rH[i] = -inv * ((fxL[0][ke] - fxR[0][kw]) + (fyL[0][kn] - fyR[0][ks]));
        rU[i] = -inv * ((fxL[1][ke] - fxR[1][kw]) + (fyL[2][kn] - fyR[2][ks]) - srcX);
        rV[i] = -inv * ((fxL[2][ke] - fxR[2][kw]) + (fyL[1][kn] - fyR[1][ks]) - srcY);
      }
    }
  }

  function step(s){
    var N = s.N, dx = s.dx, g = s.g;
    var hh = s.hh, hu = s.hu, hv = s.hv, bed = s.bed;
    macroscopic(s);
    var ux = s.ux, uy = s.uy;
    var smax = 1e-6;
    for(var i = 0; i < N; i++){
      if(hh[i] < s.hDry) continue;
      var sp = Math.abs(ux[i]) + Math.abs(uy[i]) + 2 * Math.sqrt(g * hh[i]);
      if(sp > smax) smax = sp;
    }
    var dt = Math.min(s.cfl * dx / smax, s.dtMax);
    s.dt = dt;
    var rH = s._rH || (s._rH = new Float64Array(N)), rU = s._rU || (s._rU = new Float64Array(N)), rV = s._rV || (s._rV = new Float64Array(N));
    var H1 = s._H1 || (s._H1 = new Float64Array(N)), U1 = s._U1 || (s._U1 = new Float64Array(N)), V1 = s._V1 || (s._V1 = new Float64Array(N));
    var debt = 0;
    function clampDry(H, HU, HV){
      for(var j = 0; j < N; j++){
        if(H[j] < 0){ debt -= H[j]; H[j] = 0; }
        if(H[j] < s.hDry){ HU[j] = 0; HV[j] = 0; }
      }
    }
    rhs(s, hh, hu, hv, rH, rU, rV);
    for(i = 0; i < N; i++){ H1[i] = hh[i] + dt * rH[i]; U1[i] = hu[i] + dt * rU[i]; V1[i] = hv[i] + dt * rV[i]; }
    clampDry(H1, U1, V1);
    if(s.order === 2){
      //Heun: U_new = (U + (U1 + dt L(U1))) / 2
      rhs(s, H1, U1, V1, rH, rU, rV);
      for(i = 0; i < N; i++){
        H1[i] = 0.5 * (hh[i] + H1[i] + dt * rH[i]);
        U1[i] = 0.5 * (hu[i] + U1[i] + dt * rU[i]);
        V1[i] = 0.5 * (hv[i] + V1[i] + dt * rV[i]);
      }
      clampDry(H1, U1, V1);
    }
    //Body force and semi-implicit Manning on the new state.
    var nG = g * s.manningN * s.manningN;
    for(i = 0; i < N; i++){
      var nh = H1[i], nu = U1[i], nv = V1[i];
      if(nh >= s.hDry){
        nu += dt * nh * s.accelX; nv += dt * nh * s.accelY;
        if(nG > 0){
          var uu = nu / nh, vv = nv / nh;
          var k2 = 1 / (1 + dt * nG * Math.sqrt(uu * uu + vv * vv) / Math.pow(Math.max(nh, 1e-4), 4 / 3));
          nu *= k2; nv *= k2;
        }
      }
      hh[i] = nh; hu[i] = nu; hv[i] = nv;
    }
    if(debt > 0){
      var tot = 0; for(i = 0; i < N; i++) tot += hh[i];
      if(tot > 0){ var sc = 1 - debt / tot; for(i = 0; i < N; i++){ hh[i] *= sc; hu[i] *= sc; hv[i] *= sc; } }
    }
    boundaries(s, dt);
    macroscopic(s);
    s.time += dt; s.steps++;
  }

  function boundaries(s, dt){
    var N = s.N, dx = s.dx, hh = s.hh, hu = s.hu, hv = s.hv, bed = s.bed, i;
    var sinkMask = s._sinkMask;
    if(!sinkMask){ sinkMask = s._sinkMask = new Uint8Array(N); for(var q0 = 0; q0 < s.sinks.length; q0++) sinkMask[s.sinks[q0].i] = 1; }
    for(i = 0; i < N; i++){
      if(!sinkMask[i]) continue;
      var outV = hh[i] * dx * dx;
      s.sinkOut += outV; s._sinkOutByCell[i] = (s._sinkOutByCell[i] || 0) + outV;
      hh[i] = 0; hu[i] = 0; hv[i] = 0;
    }
    if(s.fixedLevel){
      for(i = 0; i < N; i++){
        var Lv = s.fixedLevel[i];
        if(Lv !== Lv) continue;
        var hNew = Math.max(Lv - bed[i], 0), uo = velocity(s, hh[i], hu[i]), vo = velocity(s, hh[i], hv[i]);
        hh[i] = hNew; hu[i] = hNew * uo; hv[i] = hNew * vo;
      }
    }
    for(var il = 0; il < s.inlets.length; il++){
      var inl = s.inlets[il], ci = inl.i, h0 = hh[ci];
      if(inl.q !== undefined){
        var hs = Math.max(hh[inl.next], s.hMin);
        hh[ci] = hs; hu[ci] = inl.dirX * inl.q / dx; hv[ci] = inl.dirY * inl.q / dx;
      } else { hh[ci] = inl.h; hu[ci] = inl.h * inl.ux; hv[ci] = inl.h * inl.uy; }
      s.sourceIn += (hh[ci] - h0) * dx * dx;
    }
    for(var q = 0; q < s.sources.length; q++){
      var sr = s.sources[q], dhs = sr.q * dt / (dx * dx);
      hh[sr.i] += dhs; s.sourceIn += dhs * dx * dx;
    }
  }

  function run(s, nSteps){ for(var k = 0; k < nSteps; k++) step(s); return s; }
  function volume(s){ var v = 0; for(var i = 0; i < s.N; i++) v += s.hh[i]; return v * s.dx * s.dx; }
  function sinkVolume(s, cells){ var v = 0; for(var k = 0; k < cells.length; k++) v += s._sinkOutByCell[cells[k]] || 0; return v; }

  ALand.runtime.terrain.WaterFVReference = {
    create: create, step: step, run: run, macroscopic: macroscopic, volume: volume, sinkVolume: sinkVolume
  };
})();
