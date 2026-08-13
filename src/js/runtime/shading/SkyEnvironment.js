//SkyEnvironment — the scene's specular environment, synthesised from the sun state.
//
//WHY THIS EXISTS. Nothing in an a-land scene had an environment map. `PMREMGenerator`
//appeared only in the offscreen thumbnail renderers (ObjectPreview, MaterialPreview), so
//USE_ENVMAP was never defined on a live material: three's RE_IndirectSpecular contributed
//exactly zero on every object, and terrain.frag had no indirect specular term at all.
//Every surface in the world was diffuse ambient plus an analytic sun highlight.
//
//The visible cost of that is Fresnel. Both shading paths DO have Schlick on direct light
//(terrain.frag's ggxBRDF, three's stock BRDF_GGX), but the Fresnel you actually notice
//outdoors is the sky glinting off a surface at a grazing angle — wet road, leaf gloss, the
//sheen along a receding slope. That is an INDIRECT specular effect, and with no environment
//there was nothing for a surface to reflect. Everything had sun Fresnel; nothing had sky
//Fresnel.
//
//WHY IT IS SYNTHESISED RATHER THAN RENDERED — AND WHERE THAT STOPS BEING TRUE.
//
//a-starry-sky IS real and IS vendored (examples/hello-world mounts <a-starry-sky> against
//other-libraries/a-starry-sky.v1.2.0.min.js). Its atmosphere is honest scene geometry: an
//IcosahedronGeometry(5000, 4) mesh with the Rayleigh/Mie scattering material, parked at the
//camera and added straight to the scene (AtmosphereRenderer.js:78, :170). A CubeCamera can
//absolutely be pointed at it.
//
//What is missing is the MOUNT, in the two scenes this module currently runs in: the editor
//is a flat `background="color: #87ceeb"` plus an ambient light, and a compiled build declares
//no sky at all. So in those scenes there is nothing to capture, and the environment is built
//procedurally from the same SunCycle state that already drives the sun, the ambient and the
//background — which at least guarantees it cannot disagree with them.
//
//THE SWAP PATH, CONCRETELY. When a scene does carry the dome, only _equirect() is replaced:
//put the sky mesh on its own layer and render it through a CubeCamera (NOT
//PMREMGenerator.fromScene, which would capture the terrain and the props into the reflection
//too), then hand PMREM that cubemap. The throttle, the disposal and both consumers stay
//exactly as they are. a-starry-sky also already renders a 64x64 fisheye of the real sky every
//tick for auto-exposure (MeteringSurveyRenderer) — an upper-hemisphere capture that is
//another candidate source, though it carries no ground half.
//
//BOTH HALVES, AND IT IS THE ONLY SKY — READ THIS BEFORE "FIXING" THE BRIGHTNESS.
//`scene.environment` feeds indirect diffuse (iblIrradiance) and indirect specular (radiance),
//and BOTH now reach the ground and the props. This file used to say "specular only", on the
//premise that the diffuse sky already arrived as a real ambient light — which was false for
//the sky this engine is built around: a-starry-sky mounts NO AmbientLight, only three
//HemisphereLights as its SH probe, so the diffuse dome was not double-counted, it was missing.
//
//Now that both halves land, the scene's analytic sky (an AmbientLight in a compiled build,
//a-starry-sky's hemisphere lights under a real dome) is the SAME quantity a second time, so
//the two consumers stand it down whenever an environment exists:
//  - terrain  — `analyticSky` zeroes ambientLightColor and the hemi loop when u_envOn
//  - objects  — ObjectMaterial zeroes `irradiance` at the top of its indirect hook
//The consequence for tuning: this environment's brightness is now the scene's ambient knob,
//not just its highlight knob. Raising it lifts the whole diffuse floor, and there is no
//second ambient behind it to compensate.

ALand.runtime = ALand.runtime || {};

(function(){

  //Equirect resolution, and it is NOT free to change. PMREMGenerator sizes its cube faces
  //as (equirect width / 4), and the terrain shader's CubeUV texel sizes are #defines baked
  //from TerrainMaterial.ENV_CUBE_SIZE — so the width has to stay 4x that constant or the
  //terrain samples the wrong rows of the atlas. TerrainMaterial.setEnvironment re-checks the
  //produced texture and refuses a mismatch rather than rendering garbage, but the check is a
  //backstop; this is where the two are actually kept in step.
  var CUBE = (ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.ENV_CUBE_SIZE) || 64;
  var W = CUBE * 4, H = CUBE * 2;

  //How far the sun must move before the environment is worth rebuilding, in radians of
  //altitude or azimuth. A PMREM pass is not free and setSun() runs on EVERY FRAME of a
  //Lighting-panel slider drag, so without a gate a drag would issue sixty of them a second.
  //~2 degrees is below what the eye tracks in a reflection.
  var MOVE_EPS = 0.035;
  //...and how much the sky colour must shift, summed over linear RGB. Dawn and dusk swing
  //the palette hard while the sun barely moves, so altitude alone is not enough of a test.
  var COLOR_EPS = 0.02;

  //Render layer the CAPTURE path isolates the sky onto. 7 is TerrainSunCSM's CASTER_LAYER
  //(SunCSM.CASTER_LAYER) and is the only other layer a-land claims; 8 is free.
  //
  //WHY A LAYER AND NOT PMREMGenerator.fromScene(). fromScene is the tempting one-liner and it
  //is wrong here: it renders the WHOLE scene into the cubemap, so the terrain and every placed
  //prop would end up baked into the sky reflection — expensive, and a reflection of the ground
  //is not what an environment map is for. Isolating the dome on its own layer costs one line
  //and captures exactly the sky.
  var SKY_LAYER = 8;

  var _rt = null;        //WebGLRenderTarget from PMREMGenerator — ours, and ours to dispose
  var _pmrem = null;
  var _src = null;       //the equirect DataTexture the SYNTHESISED path builds from
  var _last = null;      //the sun signature we last built at
  var _cubeRT = null;    //WebGLCubeRenderTarget the CAPTURE path renders into
  var _cubeCam = null;
  var _skySrc = null;    //an Object3D whose subtree IS the sky (a-starry-sky's dome mesh)
  var _forced = false;   //invalidate() — rebuild on the next update regardless of the throttle

  function _v(c, k){ return (c && typeof c[k] === 'number') ? c[k] : 0; }

  //--- the CAPTURE path ---------------------------------------------------------------------

  //a-starry-sky's atmosphere, if this page has one and it has finished loading.
  //
  //Deliberately defensive at every hop. The dome is added to the scene only after the asset
  //manager and the WASM worker come up (AtmosphereRenderer.js:170), so a page that HAS
  //a-starry-sky still answers null for the first seconds — which is why update() re-asks every
  //call instead of resolving this once. Reaching through the sky director like this is a
  //reach into a sibling's internals; it is contained to this one function so that when
  //a-starry-sky grows a real "give me your dome" API, only this changes.
  function _findStarrySky(){
    var S = (typeof window !== 'undefined') && window.StarrySky;
    var dir = S && S.skyDirectorRef;
    var r = dir && dir.renderers;
    var atmo = r && r.atmosphereRenderer;
    var mesh = atmo && atmo.skyMesh;
    return (mesh && mesh.parent) ? mesh : null;    //parent === it is actually in the scene
  }

  //Render the sky source into a cubemap. Returns the cube texture, or null if we cannot.
  function _capture(renderer, scene){
    if(!THREE.WebGLCubeRenderTarget || !THREE.CubeCamera) return null;

    if(!_cubeRT){
      //Half-float, not byte: the sky is HDR (a-starry-sky drives physically-scaled radiance
      //and the sun disc is orders of magnitude above the dome), and clamping it to [0,1]
      //before the PMREM would throw away exactly the energy that makes a reflection read as
      //a reflection.
      _cubeRT = new THREE.WebGLCubeRenderTarget(CUBE, {
        type: THREE.HalfFloatType, format: THREE.RGBAFormat,
        generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
      });
      //near/far must bracket the dome: a-starry-sky's is an IcosahedronGeometry of radius
      //5000 parked at the camera, so anything tighter than this clips the sky itself.
      _cubeCam = new THREE.CubeCamera(1, 20000, _cubeRT);
      //Layers do NOT propagate from a CubeCamera to the six cameras it wraps — three builds
      //them as children and renders each directly, so setting _cubeCam.layers alone would
      //silently capture the entire scene. Set all six.
      for(var i = 0; i < _cubeCam.children.length; i++) _cubeCam.children[i].layers.set(SKY_LAYER);
    }

    //The dome is re-parked on the camera every tick, so capture from where it actually is.
    //Inside a 5000-unit sphere the offset barely changes any direction, but centring on the
    //dome keeps the six faces symmetric.
    _skySrc.getWorldPosition(_cubeCam.position);

    //Two things must not be live during the capture. The environment, because we are about to
    //replace the very texture a material would sample and there is no reason to read it while
    //rendering its own replacement. The background, because it would paint the flat editor sky
    //colour over faces the dome does not fill and quietly become the "reflection".
    var env = scene.environment, bg = scene.background;
    scene.environment = null; scene.background = null;
    try { _cubeCam.update(renderer, scene); }
    finally { scene.environment = env; scene.background = bg; }

    return _cubeRT.texture;
  }

  //Has the sun moved or recoloured enough to be worth a rebuild?
  function _changed(sun){
    if(!_last) return true;
    if(Math.abs(sun.altitude - _last.alt) > MOVE_EPS) return true;
    //Azimuth wraps; compare the short way round. Scaled by cos(altitude) because azimuth
    //stops meaning anything as the sun approaches the zenith.
    var dz = Math.abs(sun.azimuth - _last.az) % (Math.PI * 2);
    if(dz > Math.PI) dz = Math.PI * 2 - dz;
    if(dz * Math.cos(sun.altitude) > MOVE_EPS) return true;
    var c = sun.bg || {}, l = _last.bg;
    if(Math.abs(_v(c, 'r') - l[0]) + Math.abs(_v(c, 'g') - l[1]) + Math.abs(_v(c, 'b') - l[2]) > COLOR_EPS) return true;
    return false;
  }

  //Build the equirect radiance image for a sun state.
  //
  //Layout must match three's equirectUv(), which fromEquirectangular() uses to project:
  //  u = atan2(dir.z, dir.x)/2PI + 0.5,  v = asin(dir.y)/PI + 0.5
  //so v = 0 is straight DOWN and v = 1 is straight UP. DataTexture does not flip Y, so row
  //0 is the ground and the last row is the zenith.
  //
  //UNITS. Everything here is RADIANCE, because that is what a reflection samples, while the
  //sun state carries IRRADIANCE (what the lights are configured with). For a uniform
  //hemisphere the two differ by PI — irradiance = PI * radiance — so the sky is divided by
  //PI on the way in. Getting this wrong is invisible on a rough surface and glaring on a
  //smooth one, which is the worst way for a bug to present.
  function _equirect(sun, groundAlbedo){
    var data = new Float32Array(W * H * 4);
    var sky = sun.ambient || sun.sky || {r: 0.5, g: 0.6, b: 0.8};
    var bg  = sun.bg || sky;
    var amp = (typeof sun.ambientIntensity === 'number' ? sun.ambientIntensity : 1) / Math.PI;

    var zen = [_v(sky, 'r') * amp, _v(sky, 'g') * amp, _v(sky, 'b') * amp];
    var hor = [_v(bg, 'r') * amp, _v(bg, 'g') * amp, _v(bg, 'b') * amp];

    //The ground half of the dome. A reflective surface tilted below horizontal sees earth,
    //not sky, and filling it with sky colour is what makes synthesised environments read as
    //"floating in a void". Sunlit ground at albedo a re-radiates E*a/PI.
    var d = sun.direction || {x: 0, y: 1, z: 0};
    var sunUp = Math.max(0, _v(d, 'y'));
    var sc = sun.color || {r: 1, g: 1, b: 1};
    var si = (typeof sun.intensity === 'number' ? sun.intensity : 0);
    var gnd = [
      (hor[0] * 0.35 + _v(sc, 'r') * si * sunUp / Math.PI) * groundAlbedo[0],
      (hor[1] * 0.35 + _v(sc, 'g') * si * sunUp / Math.PI) * groundAlbedo[1],
      (hor[2] * 0.35 + _v(sc, 'b') * si * sunUp / Math.PI) * groundAlbedo[2]
    ];

    //The sun itself, as a soft glow rather than a true 0.27-degree disc. At this resolution
    //a real disc would land inside a single texel and alias into a flickering square as the
    //sun crosses texel boundaries; the glow carries the same energy where it matters, and
    //PMREM blurs it to the same thing for any roughness a landscape actually has.
    var GLOW = 64;                       //cosine exponent: tight enough to read as "the sun"
    var glowAmp = si * 4.0 / Math.PI;    //bright enough to be the highlight, not a hot pixel

    for(var iy = 0; iy < H; iy++){
      var v = (iy + 0.5) / H;
      var y = Math.sin((v - 0.5) * Math.PI);
      var r = Math.sqrt(Math.max(0, 1 - y * y));
      for(var ix = 0; ix < W; ix++){
        var u = (ix + 0.5) / W;
        var phi = (u - 0.5) * Math.PI * 2;
        var dx = r * Math.cos(phi), dz = r * Math.sin(phi);
        var o = (iy * W + ix) * 4, c0, c1, c2;

        if(y >= 0){
          //sqrt puts more of the gradient near the horizon, where the atmosphere actually
          //puts it — a linear ramp reads as a flat wash.
          var t = Math.sqrt(y);
          c0 = hor[0] + (zen[0] - hor[0]) * t;
          c1 = hor[1] + (zen[1] - hor[1]) * t;
          c2 = hor[2] + (zen[2] - hor[2]) * t;
        } else {
          //Soften the last few degrees into the horizon so the seam is not a hard line in
          //a mirror.
          var g = Math.min(1, -y * 6);
          c0 = hor[0] + (gnd[0] - hor[0]) * g;
          c1 = hor[1] + (gnd[1] - hor[1]) * g;
          c2 = hor[2] + (gnd[2] - hor[2]) * g;
        }

        var dot = dx * _v(d, 'x') + y * _v(d, 'y') + dz * _v(d, 'z');
        if(dot > 0 && si > 0){
          var k = Math.pow(dot, GLOW) * glowAmp;
          c0 += _v(sc, 'r') * k; c1 += _v(sc, 'g') * k; c2 += _v(sc, 'b') * k;
        }

        data[o] = c0; data[o + 1] = c1; data[o + 2] = c2; data[o + 3] = 1;
      }
    }
    return data;
  }

  ALand.runtime.SkyEnvironment = {

    //Tunables, exposed so a test or a panel can reach them without reaching into the closure.
    MOVE_EPS: MOVE_EPS,
    COLOR_EPS: COLOR_EPS,

    //Register the Object3D whose subtree IS the sky, so update() CAPTURES it instead of
    //synthesising a gradient. Pass null to go back to synthesis.
    //
    //The object is moved onto SKY_LAYER with enable(), not set(): it must stay on layer 0 so
    //the main camera still draws the sky the player actually looks at. All this does is make
    //it additionally visible to the capture camera, which sees nothing else.
    setSkySource: function(obj){
      if(_skySrc && _skySrc.traverse){
        _skySrc.traverse(function(o){ o.layers.disable(SKY_LAYER); });
      }
      _skySrc = obj || null;
      if(_skySrc && _skySrc.traverse){
        _skySrc.traverse(function(o){ o.layers.enable(SKY_LAYER); });
      }
      _forced = true;              //the source changed; the old environment is now wrong
      return !!_skySrc;
    },

    //Force the next update() to rebuild regardless of the throttle. A captured sky runs on
    //ITS OWN clock (a-starry-sky has its own time, weather and moon phase), so a caller that
    //knows the sky changed can say so rather than waiting for our sun signature to move.
    invalidate: function(){ _forced = true; },

    //True when update() is capturing a real dome rather than synthesising one.
    isCapturing: function(){ return !!_skySrc; },

    //Rebuild scene.environment if anything has moved far enough to matter. Safe and cheap to
    //call every frame — the throttle is the point. Returns true when a rebuild happened.
    //
    //Two sources, one output. If a sky source is registered (or a-starry-sky's dome can be
    //found), the dome is RENDERED into a cubemap; otherwise a gradient is SYNTHESISED from
    //`sun`. Both feed the same PMREM and land on the same uniforms, and — this is the part
    //that has to stay true — both produce the SAME atlas size, because fromCubemap sizes
    //itself from the cube face while fromEquirectangular uses width/4. That is why W is
    //4*CUBE. If they ever disagree, the terrain's baked-in CubeUV defines are wrong and
    //TerrainMaterial.setEnvironment will refuse the texture.
    update: function(renderer, scene, sun){
      if(!renderer || !scene || typeof THREE === 'undefined') return false;
      if(!THREE.PMREMGenerator) return false;

      //Re-ask every call rather than resolving once: a-starry-sky adds its dome to the scene
      //only after its assets and WASM worker are up, which is many frames after page load.
      if(!_skySrc){
        var found = _findStarrySky();
        if(found) this.setSkySource(found);
      }

      //A captured sky has no `sun` to throttle on and may have changed for reasons our sun
      //state cannot see, so capture leans on invalidate(); synthesis leans on the signature.
      if(!_forced){
        if(!sun) return false;
        if(!_changed(sun)) return false;
      }

      if(!_pmrem){
        _pmrem = new THREE.PMREMGenerator(renderer);
        //Pre-warm the equirect shader so the FIRST rebuild does not stall on a compile in
        //the middle of a slider drag. Guarded: three has been deprecating this and it is a
        //pure optimisation — losing it costs one hitch, calling a removed method costs the
        //whole environment.
        if(typeof _pmrem.compileEquirectangularShader === 'function') _pmrem.compileEquirectangularShader();
      }

      var next = null;
      if(_skySrc){
        var cubeTex = _capture(renderer, scene);
        if(cubeTex) next = _pmrem.fromCubemap(cubeTex);
      }

      if(!next){
        if(!sun) return false;                 //nothing to capture and nothing to synthesise
        var B = ALand.runtime.terrain && ALand.runtime.terrain.LightBake;
        var alb = (B && B.DEFAULT_ALBEDO) || [0.34, 0.32, 0.29];

        //Rebuild the source in place when the shape has not changed — one allocation for the
        //life of the scene instead of one per slider tick.
        if(!_src){
          _src = new THREE.DataTexture(_equirect(sun, alb), W, H, THREE.RGBAFormat, THREE.FloatType);
          _src.mapping = THREE.EquirectangularReflectionMapping;
          _src.minFilter = _src.magFilter = THREE.LinearFilter;
          _src.colorSpace = THREE.NoColorSpace;   //radiance, already linear — never sRGB
        } else {
          _src.image.data.set(_equirect(sun, alb));
        }
        _src.needsUpdate = true;
        next = _pmrem.fromEquirectangular(_src);
      }

      //PMREM allocates a NEW render target every call, so the previous one has to go or a
      //slider drag leaks a cubemap per rebuild. Dispose AFTER the new one exists:
      //scene.environment must never point at a freed target, not even between statements.
      if(_rt) _rt.dispose();
      _rt = next;
      _forced = false;
      scene.environment = _rt.texture;

      //Terrain is a raw ShaderMaterial, which the renderer does NOT auto-bind
      //scene.environment to (that courtesy is for materials with an envMap slot). It has to
      //be handed the same texture explicitly.
      if(ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.setEnvironment){
        ALand.runtime.TerrainMaterial.setEnvironment(_rt.texture);
      }

      //Only meaningful for the synthesised path, and only recorded when there is a sun to
      //record — a capture-driven scene leaves the signature alone so that switching back to
      //synthesis later still sees a stale reading and rebuilds.
      if(sun){
        _last = {
          alt: sun.altitude, az: sun.azimuth,
          bg: [_v(sun.bg, 'r'), _v(sun.bg, 'g'), _v(sun.bg, 'b')]
        };
      }
      return true;
    },

    //Drop everything and detach. Called when a scene is torn down; also the escape hatch if
    //someone wants the old look back.
    //
    //The sky SOURCE is not ours to dispose — it is a-starry-sky's mesh, still in the scene and
    //still being rendered for the player. We only take our layer flag back off it.
    dispose: function(scene){
      if(scene) scene.environment = null;
      if(ALand.runtime.TerrainMaterial && ALand.runtime.TerrainMaterial.setEnvironment){
        ALand.runtime.TerrainMaterial.setEnvironment(null);
      }
      if(_skySrc && _skySrc.traverse){
        _skySrc.traverse(function(o){ o.layers.disable(SKY_LAYER); });
      }
      _skySrc = null;
      if(_rt){ _rt.dispose(); _rt = null; }
      if(_src){ _src.dispose(); _src = null; }
      if(_cubeRT){ _cubeRT.dispose(); _cubeRT = null; }
      _cubeCam = null;
      if(_pmrem){ _pmrem.dispose(); _pmrem = null; }
      _last = null;
      _forced = false;
    },

    //Test seams: pure, no GPU.
    _equirect: function(sun, albedo){ return _equirect(sun, albedo || [0.34, 0.32, 0.29]); },
    _size: function(){ return [W, H]; },
    _cubeSize: function(){ return CUBE; },
    _skyLayer: function(){ return SKY_LAYER; },
    _findStarrySky: _findStarrySky
  };

})();
