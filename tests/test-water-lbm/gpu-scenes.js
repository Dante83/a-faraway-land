//gpu-scenes.js — the scenes the GPU stepper and the CPU reference are run side by side on.
//
//Every scene builds ONE opts object that both solvers take, so the only difference between
//the two runs is where the arithmetic happens.
//
//WHY MOST SCENES PIN dtMax. The CFL time step comes from a global max over the field; in
//fp32 that max lands a few ulps away from fp64's, the two runs take slightly different time
//steps, and after a few hundred steps the fields differ because they are at different
//TIMES — which says nothing about the port. So the parity scenes set dtMax below the CFL
//limit, both solvers take exactly dtMax every step, and a difference is arithmetic. The
//'cfl-dt' scene exists to check the reduction chain itself.
//
//Deterministic everywhere: no Math.random, so a rerun is the same scene.
(function(){

  function bumps(w, h, list){
    var b = new Float64Array(w * h);
    for(var y = 0; y < h; y++) for(var x = 0; x < w; x++){
      var v = 0;
      for(var k = 0; k < list.length; k++){
        var c = list[k];
        v += c[3] * Math.exp(-((x - c[0]) * (x - c[0]) + (y - c[1]) * (y - c[1])) / (c[2] * c[2]));
      }
      b[y * w + x] = v;
    }
    return b;
  }

  //A small hashed value noise, so the "creek" scene has bank texture a slope limiter can bite on.
  function noise(x, y, seed){
    var n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
    return n - Math.floor(n);
  }
  function fbm(x, y, seed){
    var v = 0, a = 0.5, f = 0.08;
    for(var o = 0; o < 4; o++){
      var xi = Math.floor(x * f), yi = Math.floor(y * f), fx = x * f - xi, fy = y * f - yi;
      fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
      var n00 = noise(xi, yi, seed + o), n10 = noise(xi + 1, yi, seed + o);
      var n01 = noise(xi, yi + 1, seed + o), n11 = noise(xi + 1, yi + 1, seed + o);
      v += a * ((n00 * (1 - fx) + n10 * fx) * (1 - fy) + (n01 * (1 - fx) + n11 * fx) * fy);
      a *= 0.5; f *= 2;
    }
    return v;
  }

  var SCENES = [
    //1. Still water over a bumpy bed. The well-balanced property, in fp32.
    { name: 'lake-at-rest', steps: 400, build: function(){
        var w = 48, h = 48, bed = bumps(w, h, [[16, 16, 6, 0.5], [32, 30, 8, 0.4], [30, 12, 4, 0.3]]);
        var d0 = new Float64Array(w * h);
        for(var i = 0; i < w * h; i++) d0[i] = 1.0 - bed[i];
        return { w: w, h: h, bed: bed, depth0: d0, edge: 'wall', dtMax: 0.02 };
      } },

    //2. The same lake 1200 m up a mountain: the fp32 story. Without the bed offset the
    //   hydrostatic reconstruction's cancellations happen at 1200 m, where an ulp is 0.1 mm,
    //   and the lake develops a current. With it, this reads like scene 1.
    { name: 'lake-at-rest-high', steps: 400, build: function(){
        var w = 48, h = 48, bed = bumps(w, h, [[16, 16, 6, 0.5], [32, 30, 8, 0.4], [30, 12, 4, 0.3]]);
        var d0 = new Float64Array(w * h);
        for(var i = 0; i < w * h; i++){ d0[i] = 1.0 - bed[i]; bed[i] += 1200; }
        return { w: w, h: h, bed: bed, depth0: d0, edge: 'wall', dtMax: 0.02 };
      } },

    //3. Islands standing out of the lake: wet/dry, and nothing may climb them.
    { name: 'dry-island', steps: 400, build: function(){
        var w = 48, h = 48, bed = bumps(w, h, [[16, 16, 6, 1.4], [32, 30, 8, 0.6]]);
        var d0 = new Float64Array(w * h);
        for(var i = 0; i < w * h; i++) d0[i] = Math.max(0, 1.0 - bed[i]);
        return { w: w, h: h, bed: bed, depth0: d0, edge: 'wall', dtMax: 0.02 };
      } },

    //4. Uniform flow driven by a body force on a periodic strip: Manning's normal speed.
    //20000 x 0.02 s = 400 s: the approach to normal depth has a time constant of u/(gS) ~ 60 s,
    //so a short run grades the transient, not Manning.
    { name: 'channel-manning', steps: 20000, build: function(){
        var w = 16, h = 16, S = 0.002, d = 0.5;
        return { w: w, h: h, bed: new Float64Array(w * h), depth0: d, edge: 'periodic',
                 accelX: 9.81 * S, manningN: 0.035, dtMax: 0.02 };
      }, uMan: Math.pow(0.5, 2 / 3) * Math.sqrt(0.002) / 0.035 },

    //5. Stoker dam break on a wet bed: a moving shock, where a flux scheme earns its keep.
    { name: 'dam-break', steps: 300, build: function(){
        var w = 256, h = 3, d0 = new Float64Array(w * h);
        for(var y = 0; y < h; y++) for(var x = 0; x < w; x++) d0[y * w + x] = (x < w / 2) ? 1.0 : 0.1;
        return { w: w, h: h, bed: new Float64Array(w * h), depth0: d0, edge: 'open',
                 manningN: 0, dtMax: 0.004 };
      } },

    //6. The one that looks like the job: a noisy valley with a carved channel, water fed by a
    //   discharge inlet at the top and drained at the bottom, banks wetting and drying.
    { name: 'creek', steps: 400, build: function(){
        var w = 128, h = 128, N = w * h;
        var bed = new Float64Array(N), d0 = new Float64Array(N);
        for(var y = 0; y < h; y++) for(var x = 0; x < w; x++){
          var i = y * w + x;
          var centre = 64 + 16 * Math.sin(y * 0.05);
          var r = Math.abs(x - centre);
          var valley = 0.004 * r * r;
          var channel = (r < 6) ? -0.8 * (1 - r / 6) : 0;
          bed[i] = 30 - 0.02 * y + Math.min(valley, 6) + channel + 0.12 * fbm(x, y, 7);
          if(r < 6) d0[i] = Math.max(0, (30 - 0.02 * y - 0.45) - bed[i]);
        }
        var inlets = [], sinks = [];
        for(var x2 = 0; x2 < w; x2++){
          var i0 = 2 * w + x2;
          if(d0[i0] > 0.001) inlets.push({ i: i0, q: 0.6, dirX: 0, dirY: 1, next: 3 * w + x2 });
          sinks.push({ i: (h - 1) * w + x2 });
        }
        return { w: w, h: h, bed: bed, depth0: d0, edge: 'open', inlets: inlets, sinks: sinks, dtMax: 0.01 };
      } },

    //7. The CFL machinery itself: no dtMax, so the reduction chain sets the step.
    { name: 'cfl-dt', steps: 20, build: function(){
        var w = 64, h = 64, bed = bumps(w, h, [[20, 20, 8, 0.6]]);
        var d0 = new Float64Array(w * h), u0 = new Float64Array(w * h);
        for(var i = 0; i < w * h; i++){ d0[i] = Math.max(0, 1.2 - bed[i]); u0[i] = 0.7; }
        return { w: w, h: h, bed: bed, depth0: d0, ux0: u0, edge: 'open' };
      } }
  ];

  (typeof window !== 'undefined' ? window : globalThis).WaterFVScenes = SCENES;
})();
