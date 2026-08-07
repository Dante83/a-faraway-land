//TextureAnalysis — the OFFLINE half of endless audio.
//
//Turns a decoded recording into a small descriptor that echo's core/texture can run forever
//without repeating. Two modes, and they answer different questions:
//
//  'grain'  Cut the recording into overlapping ~120 ms grains and record, for each, which
//           other grains sound like the ones that normally follow it. echo then random-walks
//           that graph. Output is real recorded material in a never-repeating order, so the
//           source's character survives completely. Works on almost anything continuous.
//
//  'stat'   Measure the statistics of a cochlear filterbank's envelopes — per-band level,
//           spread, skew, how the fluctuation energy is spread across RATE, and which bands
//           fluctuate together — and let echo build noise that has those statistics by
//           construction. Genuinely infinite and carries no source samples at all, but only
//           meaningful for TEXTURES (rain, wind, fire, crowd, surf). See TextureStats' header
//           for what it deliberately does not model.
//
//Why here and not at runtime: this is seconds of arithmetic over a whole recording, and
//`Echo.PHILOSOPHY = 'bake-offline-drive-parameters-at-runtime'`. What ships is a few kB of
//table; what runs is an index lookup or a filter bank.
//
//Pure + headless: takes a Float32Array of samples and a sample rate, returns plain data.
//No AudioContext, no DOM — which is also what makes it testable in node.

ALand.runtime = ALand.runtime || {};

(function(){

  var TA = {};

  //--- shared small DSP ---------------------------------------------------------------------

  //In-place iterative radix-2 FFT. Only used by the grain path (spectral features), where the
  //frame is a power of two by construction.
  function fft(re, im){
    var n = re.length, i, j, k;
    for(i = 1, j = 0; i < n; i++){
      var bit = n >> 1;
      for(; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if(i < j){ var tr = re[i]; re[i] = re[j]; re[j] = tr; var ti = im[i]; im[i] = im[j]; im[j] = ti; }
    }
    for(var len = 2; len <= n; len <<= 1){
      var ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for(i = 0; i < n; i += len){
        var cr = 1, ci = 0;
        for(k = 0; k < len / 2; k++){
          var ur = re[i + k], ui = im[i + k];
          var vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
          var vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
          re[i + k] = ur + vr; im[i + k] = ui + vi;
          re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
          var ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
  }

  //A streaming resonant bandpass in exactly the form Web Audio's BiquadFilterNode 'bandpass'
  //uses (RBJ cookbook). This being the SAME filter echo synthesises through is not incidental:
  //statistics measured through one filter shape and reproduced through another do not
  //transfer, and the result sounds like a different recording.
  function Biquad(fc, q, rate){
    var w0 = 2 * Math.PI * fc / rate, alpha = Math.sin(w0) / (2 * q), cw = Math.cos(w0);
    var a0 = 1 + alpha;
    this.b0 = alpha / a0; this.b2 = -alpha / a0;
    this.a1 = (-2 * cw) / a0; this.a2 = (1 - alpha) / a0;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
  Biquad.prototype.step = function(x){
    var y = this.b0 * x + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x;
    this.y2 = this.y1; this.y1 = y;
    return y;
  };

  function nextPow2(n){ var p = 1; while(p < n) p <<= 1; return p; }

  //Fold a multi-channel buffer to mono. Ambience is placed in the world by the spatializer,
  //so a stereo source's own imaging would only fight the HRTF panner.
  TA.toMono = function(buffer){
    var n = buffer.length, ch = buffer.numberOfChannels;
    if(ch === 1) return buffer.getChannelData(0);
    var out = new Float32Array(n);
    for(var c = 0; c < ch; c++){
      var d = buffer.getChannelData(c);
      for(var i = 0; i < n; i++) out[i] += d[i];
    }
    for(var j = 0; j < n; j++) out[j] /= ch;
    return out;
  };

  //--- grain graph ---------------------------------------------------------------------------

  TA.GRAIN_MS = 120;      //long enough to carry timbre, short enough that a jump is inaudible
  TA.GRAIN_K = 6;         //neighbours kept per grain
  TA.GRAIN_BANDS = 8;     //log-spaced spectral bands in the feature vector

  //  → { kind:'grain', version, grainMs, hopMs, count, k, neighbours, weights }
  //
  //Features per grain: log energy, 8 log-spaced band levels, and spectral centroid. Ten
  //numbers is deliberately coarse — the walk only has to avoid an audible seam, and a richer
  //descriptor makes neighbours so specific that the walk degenerates into playing the file in
  //order, which is the loop we started from.
  TA.analyseGrain = function(samples, sampleRate, opts){
    opts = opts || {};
    var grainMs = opts.grainMs || TA.GRAIN_MS;
    var k = opts.k || TA.GRAIN_K;
    var grainN = Math.max(64, Math.round(sampleRate * grainMs / 1000));
    var hopN = grainN >> 1;
    var count = Math.floor((samples.length - grainN) / hopN) + 1;
    if(count < 4) return null;                 //too short to be worth a graph
    if(count > 20000) count = 20000;           //~20 min at 60 ms hop; the table stays small
    k = Math.min(k, count - 1);

    var fftN = nextPow2(grainN), dim = TA.GRAIN_BANDS + 2;
    var feats = new Float32Array(count * dim);
    var re = new Float64Array(fftN), im = new Float64Array(fftN);
    var win = new Float64Array(grainN);
    for(var w = 0; w < grainN; w++) win[w] = 0.5 * (1 - Math.cos(2 * Math.PI * w / (grainN - 1)));

    //Log-spaced band edges over the FFT bins. Log, because a linear split would put six of
    //eight bands above 5 kHz where almost nothing that distinguishes ambience lives.
    var half = fftN >> 1, edges = [];
    for(var e = 0; e <= TA.GRAIN_BANDS; e++){
      edges.push(Math.max(1, Math.round(Math.pow(half, e / TA.GRAIN_BANDS))));
    }

    for(var g = 0; g < count; g++){
      var off = g * hopN, i;
      for(i = 0; i < fftN; i++){ re[i] = i < grainN ? samples[off + i] * win[i] : 0; im[i] = 0; }
      fft(re, im);
      var total = 0, centroidNum = 0, base = g * dim;
      for(var b = 0; b < TA.GRAIN_BANDS; b++){
        var sum = 0;
        for(i = edges[b]; i < edges[b + 1]; i++) sum += re[i] * re[i] + im[i] * im[i];
        var n2 = Math.max(1, edges[b + 1] - edges[b]);
        feats[base + b] = Math.log(sum / n2 + 1e-12);
        total += sum;
        centroidNum += sum * (edges[b] + edges[b + 1]) * 0.5;
      }
      feats[base + TA.GRAIN_BANDS] = Math.log(total + 1e-12);
      feats[base + TA.GRAIN_BANDS + 1] = total > 0 ? (centroidNum / total) / half : 0;
    }

    //Z-score each dimension, or log-energy (which spans tens) drowns out centroid (0..1) and
    //the graph ends up matching on loudness alone.
    for(var d = 0; d < dim; d++){
      var mean = 0, i2;
      for(i2 = 0; i2 < count; i2++) mean += feats[i2 * dim + d];
      mean /= count;
      var varr = 0;
      for(i2 = 0; i2 < count; i2++){ var dv = feats[i2 * dim + d] - mean; varr += dv * dv; }
      var sd = Math.sqrt(varr / count) || 1;
      for(i2 = 0; i2 < count; i2++) feats[i2 * dim + d] = (feats[i2 * dim + d] - mean) / sd;
    }

    //For each grain, the k nearest OTHER grains — measured against grain i+1, the one that
    //actually follows it. That is the substitution being made: "instead of what comes next,
    //play something that sounds like what comes next".
    var neighbours = new Int16Array(count * k);
    var weights = new Uint8Array(count * k);
    var cand = new Float64Array(k), candIdx = new Int32Array(k);
    for(var gi = 0; gi < count; gi++){
      var target = (gi + 1) % count, tb = target * dim;
      for(var s = 0; s < k; s++){ cand[s] = Infinity; candIdx[s] = -1; }
      for(var j = 0; j < count; j++){
        //Exclude the grain itself (repeating it is a stutter) but NOT its natural successor —
        //that one is the best match by definition and should stay the likeliest step.
        if(j === gi) continue;
        var jb = j * dim, dist = 0;
        for(var dd = 0; dd < dim; dd++){ var df = feats[jb + dd] - feats[tb + dd]; dist += df * df; }
        if(dist >= cand[k - 1]) continue;
        var p = k - 1;
        while(p > 0 && cand[p - 1] > dist){ cand[p] = cand[p - 1]; candIdx[p] = candIdx[p - 1]; p--; }
        cand[p] = dist; candIdx[p] = j;
      }
      //Distance → weight. exp(-d/scale) with the scale taken from the WORST kept candidate,
      //so a grain in a uniform passage (all neighbours equally good) gets an even spread and
      //one in a distinctive moment stays close to its single real match.
      var scale = cand[k - 1] > 0 && isFinite(cand[k - 1]) ? cand[k - 1] : 1;
      for(var s2 = 0; s2 < k; s2++){
        neighbours[gi * k + s2] = candIdx[s2];
        weights[gi * k + s2] = candIdx[s2] < 0 ? 0
          : Math.max(1, Math.round(255 * Math.exp(-cand[s2] / scale)));
      }
    }

    return {
      kind: 'grain', version: 1,
      grainMs: (grainN / sampleRate) * 1000,
      hopMs: (hopN / sampleRate) * 1000,
      count: count, k: k,
      neighbours: neighbours, weights: weights
    };
  };

  //--- statistical texture ------------------------------------------------------------------

  TA.STAT_BANDS = 24;
  TA.ENV_RATE = 400;      //Hz the envelope is decimated to. Above the top modulation band
                          //(64 Hz) by a comfortable margin, and small enough that a minute of
                          //envelope is a few kB rather than a few MB.
  TA.COMPRESS = 0.3;      //MUST match Echo.core.texture.COMPRESS

  //  → { kind:'stat', version, bands, modRates, envRate, mean, std, skew, kurt, mod, corr }
  TA.analyseStat = function(samples, sampleRate, opts){
    opts = opts || {};
    var nb = opts.bands || TA.STAT_BANDS;
    var envRate = opts.envRate || TA.ENV_RATE;
    var modRates = opts.modRates || [0.5, 1, 2, 4, 8, 16, 32, 64];
    if(samples.length < sampleRate * 0.5) return null;   //under half a second says nothing

    var bands = erbBands(nb, 50, Math.min(12000, sampleRate * 0.45));
    var dec = Math.max(1, Math.floor(sampleRate / envRate));
    var envN = Math.floor(samples.length / dec);
    if(envN < 32) return null;
    var actualEnvRate = sampleRate / dec;

    //One pass per band: bandpass → rectify → one-pole smooth → decimate → compress.
    var envs = [], b, i;
    var smoothA = Math.exp(-2 * Math.PI * 30 / sampleRate);   //30 Hz envelope follower
    for(b = 0; b < nb; b++){
      var f = new Biquad(bands[b].fc, bands[b].q, sampleRate);
      var env = new Float32Array(envN), y = 0, o = 0;
      for(i = 0; i < samples.length; i++){
        var v = Math.abs(f.step(samples[i]));
        y = v + smoothA * (y - v);
        if(i % dec === 0 && o < envN) env[o++] = Math.pow(Math.max(0, y), TA.COMPRESS);
      }
      envs.push(env);
    }

    //Marginal statistics of each compressed envelope. Skew is the one that matters most and
    //is most often missed: a texture is almost always positively skewed — long quiet stretches
    //with louder events on top — and a symmetric envelope is what makes bad rain sound
    //like hiss.
    var mean = [], std = [], skew = [], kurt = [];
    for(b = 0; b < nb; b++){
      var e2 = envs[b], m = 0;
      for(i = 0; i < envN; i++) m += e2[i];
      m /= envN;
      var v2 = 0, v3 = 0, v4 = 0;
      for(i = 0; i < envN; i++){ var d = e2[i] - m; var d2 = d * d; v2 += d2; v3 += d2 * d; v4 += d2 * d2; }
      v2 /= envN; v3 /= envN; v4 /= envN;
      var sd = Math.sqrt(v2) || 1e-9;
      mean.push(m); std.push(Math.sqrt(v2));
      skew.push(v3 / (sd * sd * sd));
      kurt.push(v4 / (v2 * v2 || 1e-18));
    }

    //Modulation spectrum: how much of each envelope's fluctuation sits at each RATE. This is
    //most of what tells rain (fast, dense) from a river (slow, smooth) at the same loudness.
    var mod = [];
    for(b = 0; b < nb; b++){
      var e3 = envs[b], row = [], mb;
      for(mb = 0; mb < modRates.length; mb++){
        var fc = Math.min(modRates[mb], actualEnvRate * 0.45);
        var mf = new Biquad(Math.max(0.05, fc), 1.2, actualEnvRate);
        var acc = 0;
        for(i = 0; i < envN; i++){ var mv = mf.step(e3[i] - mean[b]); acc += mv * mv; }
        row.push(Math.sqrt(acc / envN));
      }
      mod.push(row);
    }

    //Inter-band correlation, collapsed to ONE number per band: how strongly it co-fluctuates
    //with its immediate neighbours. The full matrix is 24×24; the synthesis only uses this to
    //decide how much of a shared "gust" each band mixes in, and a single coefficient is what
    //that mixing rule can actually consume. Storing 576 floats to use 24 of them would be
    //dishonest about what the model does.
    var corr = [];
    for(b = 0; b < nb; b++){
      var acc2 = 0, n2 = 0;
      for(var o2 = -2; o2 <= 2; o2++){
        var j = b + o2;
        if(o2 === 0 || j < 0 || j >= nb) continue;
        acc2 += pearson(envs[b], envs[j], mean[b], mean[j], std[b], std[j], envN);
        n2++;
      }
      corr.push(n2 ? Math.max(0, Math.min(1, acc2 / n2)) : 0);
    }

    return {
      kind: 'stat', version: 1,
      bands: bands, modRates: modRates, envRate: actualEnvRate,
      mean: mean, std: std, skew: skew, kurt: kurt, mod: mod, corr: corr
    };
  };

  function pearson(a, b, ma, mb, sa, sb, n){
    if(!(sa > 0) || !(sb > 0)) return 0;
    var acc = 0;
    for(var i = 0; i < n; i++) acc += (a[i] - ma) * (b[i] - mb);
    return (acc / n) / (sa * sb);
  }

  //ERB-spaced filterbank — the ear's own frequency spacing. Duplicated from
  //Echo.core.texture.erbBands ON PURPOSE: this module must run in a node test with no echo
  //loaded, and the two are pinned equal by a test rather than by a shared import that would
  //make a-land depend on echo's load order.
  function erbBands(n, lo, hi){
    function toErb(f){ return 21.4 * Math.log10(1 + 0.00437 * f); }
    function fromErb(e){ return (Math.pow(10, e / 21.4) - 1) / 0.00437; }
    var e0 = toErb(lo), e1 = toErb(hi), out = [];
    for(var i = 0; i < n; i++){
      var fc = fromErb(e0 + (e1 - e0) * (i / (n - 1)));
      var bw = 24.7 * (0.00437 * fc + 1);
      out.push({ fc: fc, q: Math.max(0.5, fc / bw) });
    }
    return out;
  }
  TA.erbBands = erbBands;

  //Analyse a decoded AudioBuffer. The editor's entry point.
  TA.analyse = function(kind, audioBuffer, opts){
    if(!audioBuffer || !audioBuffer.length) return null;
    var mono = TA.toMono(audioBuffer);
    if(kind === 'grain') return TA.analyseGrain(mono, audioBuffer.sampleRate, opts);
    if(kind === 'stat')  return TA.analyseStat(mono, audioBuffer.sampleRate, opts);
    return null;
  };

  //JSON-safe form for the sidecar. Typed arrays do not survive JSON.stringify as arrays, and
  //the neighbour table is the only large part — base64 keeps a 20k-grain graph at ~160 kB
  //instead of the ~700 kB a decimal array would cost.
  TA.serialize = function(desc){
    if(!desc) return null;
    if(desc.kind !== 'grain') return desc;
    return {
      kind: 'grain', version: desc.version,
      grainMs: desc.grainMs, hopMs: desc.hopMs, count: desc.count, k: desc.k,
      neighbours: b64FromBytes(new Uint8Array(desc.neighbours.buffer, desc.neighbours.byteOffset, desc.neighbours.byteLength)),
      weights: b64FromBytes(desc.weights)
    };
  };
  TA.deserialize = function(doc){
    if(!doc) return null;
    if(doc.kind !== 'grain') return doc;
    var nb = bytesFromB64(doc.neighbours);
    return {
      kind: 'grain', version: doc.version,
      grainMs: doc.grainMs, hopMs: doc.hopMs, count: doc.count, k: doc.k,
      neighbours: new Int16Array(nb.buffer, nb.byteOffset, nb.byteLength / 2),
      weights: bytesFromB64(doc.weights)
    };
  };

  function b64FromBytes(bytes){
    var s = '', CH = 0x8000;
    for(var i = 0; i < bytes.length; i += CH){
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return (typeof btoa !== 'undefined') ? btoa(s) : Buffer.from(bytes).toString('base64');
  }
  function bytesFromB64(s){
    if(typeof atob === 'undefined') return new Uint8Array(Buffer.from(s, 'base64'));
    var bin = atob(s), out = new Uint8Array(bin.length);
    for(var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  ALand.runtime.TextureAnalysis = TA;

})();

if(typeof module !== 'undefined' && module.exports){
  module.exports = ALand.runtime.TextureAnalysis;
}
