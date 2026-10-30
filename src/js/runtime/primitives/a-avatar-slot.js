//<a-avatar-slot> - an open seat for a visiting avatar; wraps the aland-avatar-slot component
//(runtime/components/aland-avatar-slot.js, contract `aland-avatar-slot/1`). Compatible with a-loveable-avatar's
//browser extension, and with any avatar system that speaks the same small DOM contract. On its own it does nothing:
//no avatar code ships with a-land, and the world never checks whether a visitor has one.
//
//  <a-avatar-slot></a-avatar-slot>                 the world's first spawn pin (or ?spawn=<id> in the URL)
//  <a-avatar-slot spawn="harbour"></a-avatar-slot> a named spawn pin
//
//Why not <a-loveable-avatar>: that is the element the visiting avatar itself is, defined by its own runtime when the
//visitor brings it in. A custom element can only be defined once, so a seat by that name would collide with (or be)
//the avatar sitting in it.
AFRAME.registerPrimitive('a-avatar-slot', {
  defaultComponents: {
    'aland-avatar-slot': {}
  },
  mappings: {
    spawn: 'aland-avatar-slot.spawn',
    'free-cam-key': 'aland-avatar-slot.freeCamKey'
  }
});
