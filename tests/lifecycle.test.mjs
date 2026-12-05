import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { build } from 'esbuild'
const bundled = await build({ entryPoints: ['src/background.mjs'], bundle: true, write: false, format: 'esm', loader: { '.woff': 'dataurl' } })
const { createCanvasController, heroStyles } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'))
const engineBundle = await build({ entryPoints: ['vendor/ascii-sharks/engine.ts'], bundle: true, write: false, format: 'esm' })
const { OceanEngine } = await import('data:text/javascript;base64,' + Buffer.from(engineBundle.outputFiles[0].text).toString('base64'))
const sheetBundle = await build({ entryPoints: ['vendor/ascii-sharks/glyph-sheet.ts'], bundle: true, write: false, format: 'esm' })
const { GlyphSheet } = await import('data:text/javascript;base64,' + Buffer.from(sheetBundle.outputFiles[0].text).toString('base64'))
import { defaults } from '../src/settings.mjs'

function createCanvasEnvironment(t) {
  const dom = new JSDOM('<div class="dsh-whales-scene"><canvas class="dsh-whales-canvas" aria-hidden="true"></canvas></div>', { pretendToBeVisual: true })
  const win = dom.window, frames = new Map(), observers = []
  let nextFrame = 0, renderCalls = 0, rectReads = 0
  const motion = new win.EventTarget(); motion.matches = false
  const context = new Proxy({
    getImageData: () => ({ data: new Uint8ClampedArray(64 * 64 * 4) }),
    measureText: () => ({ actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 3 }),
    clearRect: () => { renderCalls++ },
  }, { get: (target, key) => target[key] ?? (() => {}), set: (target, key, value) => { target[key] = value; return true } })
  win.HTMLCanvasElement.prototype.getContext = function () { return context }
  win.matchMedia = () => motion
  const listeners = []
  for (const [target, types] of [[win, ['pointermove', 'pointerdown', 'pointerup', 'pointercancel', 'blur']], [win.document, ['visibilitychange']], [win.document.documentElement, ['pointerleave']], [motion, ['change']]]) {
    const add = target.addEventListener.bind(target), remove = target.removeEventListener.bind(target)
    const tracked = new Map(types.map(type => [type, new Set()]))
    for (const [type, callbacks] of tracked) listeners.push({ type, callbacks })
    target.addEventListener = (type, callback, options) => { tracked.get(type)?.add(callback); add(type, callback, options) }
    target.removeEventListener = (type, callback, options) => { tracked.get(type)?.delete(callback); remove(type, callback, options) }
  }
  const saved = new Map(), cleanups = []
  for (const [key, value] of Object.entries({
    window: win, document: win.document, HTMLCanvasElement: win.HTMLCanvasElement,
    getComputedStyle: () => ({ colorScheme: 'light', position: 'relative', fontFamily: 'monospace' }), devicePixelRatio: 1,
    matchMedia: () => motion, MutationObserver: win.MutationObserver,
    ResizeObserver: class { constructor(fn) { this.fn = fn; observers.push(this) } observe() { queueMicrotask(() => { if (!this.disconnected) this.fn() }) } disconnect() { this.disconnected = true } },
    IntersectionObserver: class { constructor() { observers.push(this) } observe() {} disconnect() { this.disconnected = true } },
    requestAnimationFrame: fn => { frames.set(++nextFrame, fn); return nextFrame }, cancelAnimationFrame: id => frames.delete(id),
  })) { saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, value }) }
  t.after(() => {
    try { for (const cleanup of cleanups.reverse()) cleanup() }
    finally {
      for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key] }
      dom.window.close()
    }
  })
  const canvas = win.document.querySelector('canvas')
  canvas.getBoundingClientRect = () => { rectReads++; return { width: 1000, height: 760, left: 0, top: 0 } }
  return {
    win, canvas, frames, observers, motion,
    getRenderCalls: () => renderCalls,
    resetRenderCalls: () => { renderCalls = 0 },
    getRectReads: () => rectReads,
    resetRectReads: () => { rectReads = 0 },
    cleanup: fn => cleanups.push(fn),
    settle: () => new Promise(resolve => setTimeout(resolve, 0)),
    assertEngineListeners(count) { for (const { type, callbacks } of listeners) assert.equal(callbacks.size, count, `${type} listener count`) },
  }
}

test('engine paces renders to ~30fps, keeps simulation speed exact, caches pointer rect, and releases GPU canvas on destroy', async t => {
  const { win, frames, getRenderCalls, resetRenderCalls, getRectReads, resetRectReads, assertEngineListeners } = createCanvasEnvironment(t)
  for (const glyphMode of ['ascii', 'kanji']) for (const speed of [.1, 1, 10]) {
    const probe = win.document.createElement('canvas')
    probe.getBoundingClientRect = () => ({ width: 200, height: 200, left: 0, top: 0 })
    const engine = new OceanEngine(probe, [], speed, false, 1, 0, 0, 0, defaults.color, glyphMode)
    assert.equal(engine.world.constructor.name, 'World', 'All styles use stackedlol movement')
    engine.last = 0
    engine.lastRender = -Infinity
    resetRenderCalls()
    for (let frame = 1; frame <= 60; frame++) {
      frames.delete(engine.raf)
      engine.frame(frame * 1000 / 60)
    }
    assert.ok(Math.abs(engine.world.time - speed) <= Math.max(1 / 25, speed / 25), `Speed ${speed} (${glyphMode}) advances simulation proportionally (got ${engine.world.time})`)
    assert.ok(getRenderCalls() <= 32, `Render pacing caps 60Hz ticks to ~30fps (got ${getRenderCalls()})`)
    engine.destroy()
    assert.equal(probe.width, 0, 'destroy() releases canvas backing width')
    assert.equal(probe.height, 0, 'destroy() releases canvas backing height')
  }
  assertEngineListeners(0)

  // Verify pointermove does not trigger getBoundingClientRect() on every move event.
  const probe = win.document.createElement('canvas')
  let reads = 0
  probe.getBoundingClientRect = () => { reads++; return { width: 400, height: 300, left: 10, top: 20 } }
  const engine = new OceanEngine(probe, [], 1, false, 1, 0, 0, 0, defaults.color, 'ascii')
  reads = 0
  for (let i = 0; i < 20; i++) {
    win.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 50 + i, clientY: 60 + i }))
  }
  assert.equal(reads, 0, 'pointermove reuses cached bounding rect instead of forcing layout')
  assert.equal(engine.world.pointer.active, true)
  assert.equal(engine.world.pointer.x, 59)
  assert.equal(engine.world.pointer.y, 59)

  // Pointer events originating on interactive UI controls (composer/buttons) must not trigger splashes or attract whales.
  const composer = win.document.createElement('div')
  composer.setAttribute('data-composer-card', '')
  const textarea = win.document.createElement('textarea')
  composer.append(textarea)
  win.document.body.append(composer)
  engine.world.events.length = 0
  textarea.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true, clientX: 120, clientY: 120 }))
  assert.equal(engine.world.events.length, 0, 'Clicking inside composer does not drop splash ripples')
  textarea.dispatchEvent(new win.MouseEvent('pointermove', { bubbles: true, clientX: 140, clientY: 140 }))
  assert.equal(engine.world.pointer.active, false, 'Hovering over composer pauses pointer attraction')
  composer.remove()

  engine.destroy()
  assertEngineListeners(0)
  void getRectReads; void resetRectReads
})

test('hero canvas controller reuses engine across appearance changes and fully disposes when leaving hero screen', async t => {
  const { win, canvas, frames, observers, motion, settle, assertEngineListeners, cleanup } = createCanvasEnvironment(t)
  const controller = createCanvasController()
  cleanup(() => controller.dispose())

  let settings = { ...defaults }
  controller.sync(canvas, settings, false)
  await settle()
  assert.ok(controller.engine)
  assert.equal(frames.size, 1)
  assertEngineListeners(1)

  // Appearance updates (including live renderMode switch) reuse the existing engine without dropping the rAF loop.
  const firstEngine = controller.engine
  const observerCount = observers.length
  settings = { ...settings, color: '#ec4899', speed: 1.5, opacity: .6, wake: 2, renderMode: 'poetic' }
  controller.sync(canvas, settings, true)
  assert.equal(controller.engine, firstEngine, 'Appearance & renderMode updates keep the running engine')
  assert.equal(controller.engine.world.renderMode, 'poetic')
  assert.equal(observers.length, observerCount)
  assert.equal(canvas.style.opacity, '0.6')
  assert.equal(frames.size, 1)
  settings = { ...settings, renderMode: 'physics' }
  controller.sync(canvas, settings, true)
  assert.equal(controller.engine, firstEngine)
  assert.equal(controller.engine.world.renderMode, 'physics')

  // Population / glyph / font changes cleanly dispose the previous engine and recreate one.
  for (const species of ['orca', 'humpback']) for (const glyphMode of ['hanzi', 'kanji', 'ascii']) {
    settings = { ...settings, species, glyphMode }
    controller.sync(canvas, settings, false)
    await settle()
    assert.equal(frames.size, 1, 'Species/glyph change leaves exactly one rAF loop')
    assertEngineListeners(1)
    assert.ok(canvas.style.fontFamily.includes(glyphMode !== 'ascii' ? 'Whales Hanzi' : 'Whales Mono'))
  }

  // Local font selection applies and falls back when blank.
  settings = { ...settings, fontSource: 'local', asciiFont: 'Consolas', hanziFont: '方正屏显雅宋简体' }
  controller.sync(canvas, settings, false)
  assert.match(canvas.style.fontFamily, /^"?Consolas"?,/)
  settings = { ...settings, glyphMode: 'hanzi' }
  controller.sync(canvas, settings, false)
  assert.ok(canvas.style.fontFamily.includes('方正屏显雅宋简体'))
  settings = { ...settings, hanziFont: '' }
  controller.sync(canvas, settings, false)
  assert.ok(canvas.style.fontFamily.startsWith('"Whales Hanzi"'))

  // Reduced motion and hidden tab stop the animation loop.
  motion.matches = true
  motion.dispatchEvent(new win.Event('change'))
  assert.equal(frames.size, 0)
  motion.matches = false
  motion.dispatchEvent(new win.Event('change'))
  assert.equal(frames.size, 1)
  Object.defineProperty(win.document, 'hidden', { configurable: true, value: true })
  win.document.dispatchEvent(new win.Event('visibilitychange'))
  assert.equal(frames.size, 0)
  Object.defineProperty(win.document, 'hidden', { configurable: true, value: false })
  win.document.dispatchEvent(new win.Event('visibilitychange'))
  assert.equal(frames.size, 1)

  // Entering an Agent loop session (hero=false → canvas unmounted → sync(null, ...) / dispose) stops all rendering.
  controller.sync(null, settings, false)
  assert.equal(controller.engine, undefined)
  assert.equal(frames.size, 0)
  assert.equal(canvas.width, 0)
  assert.equal(canvas.height, 0)
  assert.ok(observers.every(o => o.disconnected))
  assertEngineListeners(0)

  // Disabling via settings also tears down immediately.
  controller.sync(canvas, { ...defaults, enabled: true }, false)
  assert.equal(frames.size, 1)
  controller.sync(canvas, { ...defaults, enabled: false }, false)
  assert.equal(controller.engine, undefined)
  assert.equal(frames.size, 0)
  assertEngineListeners(0)

  // Hero stylesheet contains no chat mist and uses display:contents + z-index:-1 for conversation.hero.frame.
  assert.match(heroStyles, /\.dsh-whales-scene\{display:contents\}/)
  assert.match(heroStyles, /\.dsh-whales-canvas\{[^}]*z-index:-1/)
  assert.equal(heroStyles.includes('dsh-whales-chat-mist'), false)
})

test('GlyphSheet packs unique (glyph, color) tiles into a single canvas and disposes cleanly', t => {
  let canvases = 0, fillTexts = 0, drawImages = 0
  const mkCtx = () => new Proxy({
    measureText: () => ({ actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 2 }),
    fillText: () => { fillTexts++ },
    drawImage: () => { drawImages++ },
  }, { get: (o, k) => o[k] ?? (() => {}), set: (o, k, v) => { o[k] = v; return true } })
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => { canvases++; return { width: 0, height: 0, getContext: mkCtx } } } })
  t.after(() => { if (prev) Object.defineProperty(globalThis, 'document', prev); else delete globalThis.document })

  const sheet = new GlyphSheet(600, 0.74, 'monospace', false)
  sheet.configure(16, 24, 2, 14)
  const target = mkCtx()
  for (let i = 0; i < 50; i++) {
    sheet.draw(target, 'S', '#eeeeee', i * 16, 0)
    sheet.draw(target, '@', '#181818', i * 16, 24)
  }
  assert.equal(canvases, 1, 'GlyphSheet allocates only one shared offscreen canvas')
  assert.equal(sheet.size, 2, 'Only two unique (glyph, color) tiles rasterized')
  assert.equal(fillTexts, 2, 'fillText runs once per unique tile, not per draw call')
  assert.equal(drawImages, 100, 'Every draw blits from the packed sprite sheet')
  sheet.dispose()
  assert.equal(sheet.size, 0)
})
