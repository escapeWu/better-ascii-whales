import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { defaults, normalize } from '../src/settings.mjs'

const bundled = await build({
  stdin: {
    contents: `
      export { World, SHARK_NODES } from './vendor/ascii-sharks/world.ts';
      export { AsciiRenderer } from './vendor/ascii-sharks/renderer.ts';
      export { RippleField } from './vendor/ascii-sharks/ripples.ts';
      export { PoeticField } from './vendor/ascii-sharks/poetic.ts';
      export { Painter } from './vendor/ascii-kanji-sharks/painter.js';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: 'esm',
})
const { World, SHARK_NODES, AsciiRenderer, RippleField, PoeticField, Painter } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64')
)

test('RippleField propagates isotropic circular waves, stays bounded, and sleeps when calm', () => {
  const field = new RippleField()
  field.resize(1280, 800)
  assert.equal(field.active, false)
  assert.ok(field.gw <= 129 && field.gh <= 85, 'Physical grid stays capped for low CPU cost')

  // Drop a single stone in the center.
  field.impulse(640, 400, 36, 1.35)
  assert.equal(field.active, true)

  for (let i = 0; i < 18; i++) field.step(1 / 30, 0.04)
  assert.ok(field.visibleCount > 10, 'Wavefront expands into visible ring cells')

  // Check cardinal vs diagonal symmetry (9-point isotropic Laplacian should keep wavefronts circular).
  const rProbe = 110
  const hEast = Math.abs(field.sample(640 + rProbe, 400))
  const hNorth = Math.abs(field.sample(640, 400 - rProbe))
  const d = rProbe / Math.SQRT2
  const hDiag = Math.abs(field.sample(640 + d, 400 + d))
  assert.ok(Math.abs(hEast - hNorth) < 0.05, 'Cardinal symmetry preserved')
  assert.ok(Math.abs(hEast - hDiag) < 0.14, 'Diagonal isotropy preserved without diamond artifact')

  // Stress-test repeated heavy strokes: heights stay strictly finite and bounded.
  for (let i = 0; i < 20; i++) field.stroke(100 + i * 25, 200, 140 + i * 25, 240, 32, 1.4)
  for (let i = 0; i < 10; i++) field.step(1 / 30, 0.04)
  for (let i = 0; i < field.curr.length; i++) {
    assert.ok(Number.isFinite(field.curr[i]) && Math.abs(field.curr[i]) <= 1.61)
  }

  // Let energy decay completely: field must auto-sleep to zero cost.
  for (let i = 0; i < 320; i++) field.step(1 / 30, 0.04)
  assert.equal(field.active, false, 'Calm heightfield goes to sleep')
  assert.equal(field.visibleCount, 0)
})

test('mouse-whale physics: gentle hover surfaces whale, fast swipe startles, tap dives, open click creates lure', () => {
  const world = new World([{ kind: 'whale', size: 0.72 }], 20)
  world.resize(1200, 800, 8, 12)
  const whale = world.sharks[0]
  whale.hunger = 0
  const baseDepth = whale.baseDepth

  // Place whale horizontally in open water.
  const placeWhale = (cx, cy) => {
    whale.heading = 0
    whale.speed = 40
    const seg = whale.length / (SHARK_NODES - 1)
    for (let k = 0; k < SHARK_NODES; k++) {
      whale.nodes[k * 2] = cx - k * seg
      whale.nodes[k * 2 + 1] = cy
    }
  }

  // 1. Gentle hover nearby -> curiosity rises and whale surfaces slightly.
  placeWhale(400, 260)
  world.pointer = { x: 560, y: 260, active: true, vx: 10, vy: 0, speed: 10, down: false }
  for (let i = 0; i < 60; i++) world.step(1 / 60)
  assert.ok(whale.curiosity > 0.35, `Expected curiosity > 0.35, got ${whale.curiosity}`)
  assert.ok(whale.depth > baseDepth + 0.03, `Expected whale to surface toward viewer (depth ${whale.depth} > ${baseDepth})`)

  // 2. Tap directly on the whale's back -> gentle dive + dive ripple events.
  placeWhale(500, 300)
  world.events.length = 0
  world.splash(460, 300)
  assert.ok(whale.diveTimer > 2.5, 'Tapping whale back starts dive timer')
  assert.ok(world.events.some(e => e.kind === 'dive'), 'Tapping whale emits dive ripples along body')
  assert.equal(world.lures.length, 0, 'Tapping whale does not spawn an open-water lure')
  for (let i = 0; i < 45; i++) world.step(1 / 60)
  assert.ok(whale.depth < baseDepth - 0.1, `Expected whale to dive deeper (depth ${whale.depth} < ${baseDepth})`)

  // 3. Fast swipe near whale snout -> startle + burst speed.
  placeWhale(500, 520)
  whale.diveTimer = 0
  whale.startle = 0
  const speedBefore = whale.speed
  world.pointer = { x: 560, y: 510, active: true, vx: 900, vy: 200, speed: 920, down: false }
  for (let i = 0; i < 15; i++) {
    world.pointer.speed = 920
    world.step(1 / 60)
  }
  assert.ok(whale.startle > 0.4, `Fast swipe should startle whale (got ${whale.startle})`)
  assert.ok(whale.speed > speedBefore * 1.2, 'Startled whale accelerates')

  // 4. Click on open water far from whale -> splash + lure.
  placeWhale(200, 200)
  world.events.length = 0
  world.splash(950, 620)
  assert.ok(world.events.some(e => e.kind === 'splash'))
  assert.equal(world.lures.length, 1)

  // 5. Dragging creates continuous drag events.
  world.events.length = 0
  world.drag(300, 300, 340, 315, 220)
  assert.ok(world.events.some(e => e.kind === 'drag'))

  // 6. interactive=false disables mouse attraction and lures.
  world.interactive = false
  world.lures.length = 0
  world.splash(950, 620)
  assert.equal(world.lures.length, 0)
  assert.equal(normalize({ interactive: false }).interactive, false)
  assert.equal(normalize({ interactive: 'nope' }).interactive, defaults.interactive)
})

test('AsciiRenderer and Kanji Painter draw wavefront glyphs when wake > 0 and stay silent when wake === 0', t => {
  const drawn = []
  const ctx = new Proxy({
    fillText(glyph) { drawn.push(glyph) },
    getImageData: () => ({ data: new Uint8ClampedArray(64 * 64 * 4) }),
    measureText: () => ({ actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 3 }),
  }, { get: (o, k) => o[k] ?? (() => {}), set: (o, k, v) => { o[k] = v; return true } })
  const createCanvas = () => ({ getContext: () => ctx })
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevStyle = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: createCanvas } })
  Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: () => ({ fontFamily: 'monospace' }) })
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document
    if (prevStyle) Object.defineProperty(globalThis, 'getComputedStyle', prevStyle); else delete globalThis.getComputedStyle
  })

  // ASCII renderer: splash produces directional wavefront characters (- | / \ ~ = ·).
  const world = new World([], 0)
  world.resize(800, 600, 8, 12)
  const ascii = new AsciiRenderer(createCanvas(), true, 1, 0, 1, 'ascii')
  ascii.resize(800, 600, 1)
  world.splash(400, 300)
  drawn.length = 0
  for (let i = 0; i < 6; i++) ascii.render(world, 1 / 30)
  assert.ok(drawn.some(g => ['-', '|', '/', '\\', '~', '=', ':'].includes(g)), 'ASCII mode draws directional wavefront glyphs')

  // wake = 0 suppresses ripples completely.
  ascii.setTheme(true, 0, 0, '#4d6bfe')
  world.splash(400, 300)
  drawn.length = 0
  ascii.render(world, 1 / 30)
  assert.equal(drawn.length, 0, 'wake=0 draws no ripples')

  // Kanji Painter: splash produces Kanji ripple glyphs.
  const painter = new Painter(createCanvas(), 1)
  painter.resize(800, 600, 1)
  painter.setTheme(true, 0, 1, '#4d6bfe')
  world.splash(400, 300)
  for (let i = 0; i < 6; i++) painter.render(world, 1 / 30)
  assert.ok(painter.touched.some(i => ['丶', '氵', '紋', '波', '漣', '漪'].includes(painter.glyph[i])), 'Kanji mode draws physical ripple glyphs')
})

test('PoeticField blooms ease-out multi-echo rings, enforces skim spacing, and auto-sleeps', () => {
  const field = new PoeticField()
  field.resize(1280, 800)
  assert.equal(field.active, false)

  // Stone drop spawns 3 staggered concentric echo rings + drifting motes.
  field.stone(640, 400, 1.0)
  assert.equal(field.active, true)
  field.step(0.1)
  assert.equal(field.activeRingCount, 3)
  assert.ok(field.activeMoteCount >= 4)

  // Ease-out expansion: radius grows faster early than late.
  const primary = field.rings.find(r => r.active && r.age >= 0)
  const rEarly0 = primary.radius
  field.step(0.5)
  const deltaEarly = primary.radius - rEarly0
  field.step(1.2)
  const rLate0 = primary.radius
  field.step(0.5)
  const deltaLate = primary.radius - rLate0
  assert.ok(deltaEarly > deltaLate, `Ease-out ring should slow down as it fades (${deltaEarly.toFixed(1)} > ${deltaLate.toFixed(1)})`)

  // Skim enforces spatial spacing so gentle pointer movement doesn't spam overlapping rings.
  field.clear()
  field.skim(100, 100, 110, 100, 0.5)
  field.step(0.05)
  const countAfterFirst = field.activeRingCount
  field.skim(110, 100, 120, 100, 0.5)
  field.step(0.05)
  assert.equal(field.activeRingCount, countAfterFirst, 'Tiny move below spacing threshold does not spam rings')
  field.skim(120, 100, 200, 100, 0.5)
  field.step(0.05)
  assert.ok(field.activeRingCount > countAfterFirst, 'Spaced move spawns next poetic stepping ring')

  // Stress test pool recycling: counts stay strictly bounded.
  for (let i = 0; i < 60; i++) field.stone(200 + i * 10, 300, 1.0)
  field.step(0.05)
  assert.ok(field.activeRingCount <= 16)
  assert.ok(field.activeMoteCount <= 36)

  // After sufficient time, all rings and motes finish and field sleeps at 0 cost.
  for (let i = 0; i < 60; i++) field.step(0.1)
  assert.equal(field.active, false, 'PoeticField auto-sleeps when all echoes fade')
  assert.equal(field.activeRingCount, 0)
  assert.equal(field.activeMoteCount, 0)
})

test('renderMode switches cleanly between physics and poetic in ASCII, Hanzi, and Kanji modes', t => {
  assert.equal(defaults.renderMode, 'physics')
  assert.equal(normalize({ renderMode: 'poetic' }).renderMode, 'poetic')
  assert.equal(normalize({ renderMode: 'physics' }).renderMode, 'physics')
  assert.equal(normalize({ renderMode: 'invalid' }).renderMode, 'physics')

  const drawn = []
  const ctx = new Proxy({
    fillText(glyph) { drawn.push(glyph) },
    getImageData: () => ({ data: new Uint8ClampedArray(64 * 64 * 4) }),
    measureText: () => ({ actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 3 }),
  }, { get: (o, k) => o[k] ?? (() => {}), set: (o, k, v) => { o[k] = v; return true } })
  const createCanvas = () => ({ getContext: () => ctx })
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevStyle = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: createCanvas } })
  Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: () => ({ fontFamily: 'monospace' }) })
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document
    if (prevStyle) Object.defineProperty(globalThis, 'getComputedStyle', prevStyle); else delete globalThis.getComputedStyle
  })

  // ASCII poetic mode: draws curved arcs / poetic glyphs without filling energy grid.
  const world = new World([], 0)
  world.renderMode = 'poetic'
  world.resize(800, 600, 8, 12)
  const ascii = new AsciiRenderer(createCanvas(), true, 1, 0, 1, 'ascii')
  ascii.resize(800, 600, 1)
  ascii.setTheme(true, 0, 1, '#4d6bfe', false, 'primary', 'poetic')
  world.splash(400, 300)
  drawn.length = 0
  for (let i = 0; i < 8; i++) ascii.render(world, 1 / 20)
  assert.ok(drawn.some(g => ['(', ')', '~', '-', '/', '\\', '·', '*', '+'].includes(g)), 'ASCII poetic mode draws arc & glint glyphs')

  // wake = 0 suppresses poetic ripples completely.
  ascii.setTheme(true, 0, 0, '#4d6bfe', false, 'primary', 'poetic')
  world.splash(400, 300)
  drawn.length = 0
  ascii.render(world, 1 / 20)
  assert.equal(drawn.length, 0, 'wake=0 draws no poetic ripples')

  // Hanzi poetic mode: draws bundled calligraphic strokes / water accents.
  const hanzi = new AsciiRenderer(createCanvas(), true, 1, 0, 1, 'hanzi')
  hanzi.resize(800, 600, 1)
  hanzi.setTheme(true, 0, 1, '#4d6bfe', false, 'primary', 'poetic')
  world.splash(400, 300)
  drawn.length = 0
  for (let i = 0; i < 8; i++) hanzi.render(world, 1 / 20)
  assert.ok(drawn.some(g => ['一', '丨', '丿', '丶', '〜', '·', '、', '汐', '氵', '水', '浪', '潮'].includes(g)), 'Hanzi poetic mode draws bundled calligraphic water strokes')

  // Kanji poetic mode: draws bundled calligraphic Kanji strokes.
  const painter = new Painter(createCanvas(), 1)
  painter.resize(800, 600, 1)
  painter.setTheme(true, 0, 1, '#4d6bfe', 'primary', 'poetic')
  world.splash(400, 300)
  for (let i = 0; i < 8; i++) painter.render(world, 1 / 20)
  assert.ok(painter.touched.some(i => ['一', '丨', 'ノ', '丶', '〜', '、', '汐', '氵', '氷', '永', '浪', '潮'].includes(painter.glyph[i])), 'Kanji poetic mode draws bundled calligraphic strokes')
})
