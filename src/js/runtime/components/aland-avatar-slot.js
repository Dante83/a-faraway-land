//An open seat for a visiting avatar. The world says "someone may walk here, starting at a spawn
//point"; WHO walks is up to whatever avatar system the visitor brings (a browser extension, a
//script on the page). a-land ships no avatar code and links to none: this file is the whole of its
//side, a small DOM contract that any avatar system can claim.
//
//  <a-entity aland-avatar-slot></a-entity>                  (Compile Land writes one into every build)
//  <a-entity aland-avatar-slot="spawn: harbour"></a-entity> (a named spawn pin instead of the first one)
//
//A page can also pick the spawn with ?spawn=<id> in its URL.
//
//THE CONTRACT (`aland-avatar-slot/1`), for an avatar system:
//  1. Find it:   document.querySelector('[aland-avatar-slot]').components['aland-avatar-slot']
//                (or listen for `aland-avatar-slot-ready` on the scene, detail = the same component).
//  2. Wait:      slot.whenReady() -> Promise<{ spawn: {id, x, y, z, yaw, label}, terrain: <land-terrain api>,
//                (yaw: an A-Frame heading in radians, 0 facing -Z, turning left as it grows)
//                camera: <camera entity> }>. It resolves once the world has settled and the loading
//                curtain has lifted, so the ground under the spawn has streamed in.
//  3. Claim:     var seat = slot.claim({});   (null when someone else holds it)
//                The world stands its own camera controls down (WASD fly, Q/E/Space, mouse look) so
//                the visitor's keys drive the avatar instead. seat.camera is the camera to drive.
//  4. Listen:    `aland-avatar-freecam` on the scene, detail {on}: the visitor pressed F to look
//                around with the world's own free camera (on) or came back (off). While it is on,
//                leave the camera and the keys alone.
//  5. Leave:     seat.release(): the world's own camera controls come back.
//
//PRIVACY. The world never asks whether an avatar system is installed and has no way to: the slot
//announces itself (the loading curtain's `notice`) and waits. Something only claims it when the
//visitor brought their avatar in themselves.
//
//The ground, water and contact queries the avatar walks by are land-terrain's api (`terrain`
//above; docs in the README's avatar section and land-terrain.js).
(function(){
  if(typeof AFRAME === 'undefined'){
    console.warn('[a-land] aland-avatar-slot: AFRAME not loaded; skipping');
    return;
  }

  var VERSION = 'aland-avatar-slot/1';
  //The world's own camera controls, stood down while a visitor's avatar holds the seat.
  var CAMERA_CONTROLS = ['wasd-controls', 'aland-fly-controls', 'look-controls'];

  function spawnFromUrl(){
    try { return new URLSearchParams(window.location.search).get('spawn') || ''; } catch(e){ return ''; }
  }

  AFRAME.registerComponent('aland-avatar-slot', {
    schema: {
      spawn:       {type: 'string', default: ''},      //spawn pin id; '' = ?spawn=, else the first valid one
      freeCamKey:  {type: 'string', default: 'KeyF'},  //toggles the world's free camera while claimed
      //Said on the loading curtain. It is only a welcome: the world never looks for, and cannot tell,
      //whether the visitor has an avatar extension. Bringing one in is the visitor's own act ('' = say nothing).
      notice:      {type: 'string', default: 'Visitors welcome: bring your own avatar from your avatar extension\u2019s toolbar button.'}
    },

    init: function(){
      var self = this;
      this.version = VERSION;
      this.holder = null;
      this.freeCam = false;
      this._saved = null;
      this._ready = null;
      this._entered = !(window.ALand && ALand.loading && ALand.loading.state &&
                        ALand.loading.state() !== 'entered' && ALand.loading.state() !== 'idle');
      this._onEntered = function(){ self._entered = true; };
      window.addEventListener('aland-entered', this._onEntered);
      this._onKey = function(e){
        var t = e.target, tag = t && t.tagName;
        if(tag === 'INPUT' || tag === 'TEXTAREA' || (t && t.isContentEditable)) return;
        if(e.code !== self.data.freeCamKey || e.repeat || !self.holder) return;
        self.setFreeCam(!self.freeCam);
      };
      window.addEventListener('keydown', this._onKey);
      if(this.data.notice && window.ALand && ALand.loading && ALand.loading.setNote) ALand.loading.setNote(this.data.notice);
      var scene = this.el.sceneEl;
      var announce = function(){ scene.emit('aland-avatar-slot-ready', self, false); };
      if(scene.hasLoaded) announce(); else scene.addEventListener('loaded', announce, {once: true});
    },

    remove: function(){
      window.removeEventListener('aland-entered', this._onEntered);
      window.removeEventListener('keydown', this._onKey);
      if(this.holder) this.holder.release();
    },

    _terrain: function(){
      var el = this.el.sceneEl.querySelector('[land-terrain]');
      var comp = el && el.components && el.components['land-terrain'];
      return comp && comp.api ? comp.api : null;
    },

    _camera: function(){
      var cam = this.el.sceneEl.camera;
      return cam && cam.el ? cam.el : this.el.sceneEl.querySelector('[camera]');
    },

    //Where to start: the named pin, else the first valid pin, else the ground under the camera.
    //yaw faces the way the world's camera was looking, so the visitor arrives looking at the view
    //the world author framed.
    _spawn: function(api){
      var want = this.data.spawn || spawnFromUrl();
      var pins = api.getSpawnPoints ? api.getSpawnPoints() : [];
      var pin = null;
      for(var i = 0; i < pins.length && !pin; i++){ if(want && pins[i].id === want) pin = pins[i]; }
      if(!pin && api.getSpawnPoint) pin = api.getSpawnPoint();
      var cam = this._camera(), o = cam && cam.object3D;
      var yaw = 0;
      if(o){
        var dir = new AFRAME.THREE.Vector3();
        o.getWorldDirection(dir);           //a camera looks down its -Z; this is +Z in world space
        if(Math.abs(dir.x) + Math.abs(dir.z) > 1e-6) yaw = Math.atan2(dir.x, dir.z);
      }
      var x = pin ? pin.x : (o ? o.position.x : 0);
      var z = pin ? pin.z : (o ? o.position.z : 0);
      var y = pin ? pin.y : NaN;
      var g = api.getGroundAt ? api.getGroundAt(x, z) : null;
      if(g && isFinite(g.y)) y = g.y;
      else if(!isFinite(y) && api.getHeightAt) y = api.getHeightAt(x, z, NaN);
      if(!isFinite(y)) y = 0;
      return {id: pin ? pin.id : null, label: pin ? (pin.label || pin.id) : null, x: x, y: y, z: z, yaw: yaw};
    },

    whenReady: function(){
      var self = this;
      if(this._ready) return this._ready;
      this._ready = new Promise(function(resolve){
        var poll = function(){
          var api = self._terrain();
          var settled = api && api.isReady && api.isReady() && self._entered;
          if(settled){
            resolve({spawn: self._spawn(api), terrain: api, camera: self._camera(), version: VERSION});
            return;
          }
          setTimeout(poll, 200);
        };
        poll();
      });
      return this._ready;
    },

    //Take the seat. info: {name?} (shown nowhere yet; kept for a future "who is here" list).
    claim: function(info){
      if(this.holder) return null;
      var self = this, cam = this._camera();
      this._saved = this._standDown(cam);
      var seat = {
        info: info || {},
        camera: cam,
        release: function(){
          if(self.holder !== seat) return;
          self.holder = null;
          self.freeCam = false;
          self._restore(self._saved);
          self._saved = null;
          self.el.sceneEl.emit('aland-avatar-released', {info: seat.info}, false);
        }
      };
      this.holder = seat;
      this.el.sceneEl.emit('aland-avatar-claimed', {info: seat.info}, false);
      return seat;
    },

    //The world's free camera, on top of a claimed seat: F to look around, F again to come back.
    setFreeCam: function(on){
      if(!this.holder || on === this.freeCam) return;
      this.freeCam = on;
      if(on){ this._restore(this._saved); }
      else{ this._saved = this._standDown(this._camera()); }
      this.el.sceneEl.emit('aland-avatar-freecam', {on: on}, false);
    },

    _standDown: function(cam){
      var saved = {cam: cam, controls: {}};
      if(!cam) return saved;
      CAMERA_CONTROLS.forEach(function(name){
        var c = cam.components[name];
        if(!c) return;
        saved.controls[name] = c.data.enabled !== false;
        cam.setAttribute(name, 'enabled', false);
      });
      //A held key at the moment of the handover must not leave the camera drifting.
      var wasd = cam.components['wasd-controls'];
      if(wasd && wasd.velocity) wasd.velocity.set(0, 0, 0);
      return saved;
    },

    _restore: function(saved){
      if(!saved || !saved.cam) return;
      var cam = saved.cam;
      Object.keys(saved.controls).forEach(function(name){
        if(cam.components[name]) cam.setAttribute(name, 'enabled', saved.controls[name]);
      });
      //look-controls keeps its own pitch/yaw objects; bring them round to wherever the visitor's
      //camera ended up, or the view snaps back to where it was before the claim.
      var look = cam.components['look-controls'];
      if(look && look.pitchObject && look.yawObject){
        var e = new AFRAME.THREE.Euler().setFromQuaternion(cam.object3D.quaternion, 'YXZ');
        look.pitchObject.rotation.x = e.x;
        look.yawObject.rotation.y = e.y;
      }
    }
  });
})();
