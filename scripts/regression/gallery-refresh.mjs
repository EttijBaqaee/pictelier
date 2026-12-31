// Node 26, synthetic touch events only. Never navigate an actual page.
import assert from 'node:assert/strict'
import { bindGalleryRefresh } from '../../src/lib/viewport.ts'

class Box extends EventTarget {
  constructor(parentElement = null, scrollHeight = 100) {
    super()
    Object.assign(this, { parentElement, scrollHeight, clientHeight: 100, scrollTop: 0, style: { overflowY: 'auto' } })
  }
  closest() { return this.editing ? this : null }
}
globalThis.Element = globalThis.HTMLElement = Box
let reloads = 0, busy = false, overlay = false, phase = null
globalThis.window = { getComputedStyle: node => node.style, location: { reload: () => reloads++ } }
globalThis.document = Object.assign(new EventTarget(), {
  body: new Box(), scrollingElement: new Box(), querySelector: () => overlay,
})
const gallery = new Box(document.body, 500), card = new Box(gallery)
const unbind = bindGalleryRefresh(gallery, value => { phase = value }, () => !busy)
function send(type, y = 0, x = 0, fingers = 1) {
  const point = { identifier: 1, clientX: x, clientY: y }
  const event = Object.assign(new Event(type, { cancelable: true }), {
    touches: type === 'touchend' ? [] : Array(fingers).fill(point), changedTouches: [point],
  })
  Object.defineProperty(event, 'target', { value: card })
  gallery.dispatchEvent(event)
  return event.defaultPrevented
}
const start = () => send('touchstart'), move = (...args) => send('touchmove', ...args)
const end = (y = 130, x = 0) => send('touchend', y, x)
function pull() { start(); move(120); end() }
start(); assert(move(35)); assert.equal(phase, false); move(96); assert.equal(phase, true)
assert.equal(reloads, 0); end(96); end(); assert.equal(reloads, 1); assert.equal(phase, null)
gallery.scrollHeight = 100; pull(); assert.equal(reloads, 2); gallery.scrollHeight = 500
start(); move(95); end(95)
start(); move(120); move(30); end(30)
start(); move(120); end(20)
start(); assert(!move(2, 45)); move(120); end()
start(); move(120); end(110, 120)
start(); assert(!move(-28)); move(120); end()
start(); move(120); move(120, 0, 2); end()
start(); move(120); send('touchcancel'); end()
start(); move(120); document.dispatchEvent(new Event('visibilitychange')); end()
gallery.scrollTop = 10; start(); gallery.scrollTop = 0; move(120); end()
card.scrollHeight = 200; pull(); card.scrollHeight = 100
card.editing = true; pull(); card.editing = false
document.body.style.overflow = 'hidden'; pull(); document.body.style.overflow = ''
busy = true; pull(); busy = false
start(); move(120); busy = true; end(); busy = false
overlay = true; pull(); overlay = false
start(); move(120); overlay = true; end(); overlay = false
assert.equal(reloads, 2); assert.equal(phase, null)
pull(); assert.equal(reloads, 3)
unbind(); pull(); assert.equal(reloads, 3)
console.log('PASS gallery refresh: threshold, empty gallery, release only, cancel, axis, scroll, overlays, upload and cleanup')
