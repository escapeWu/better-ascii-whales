import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { defaults, normalize } from '../src/settings.mjs'

const bundled = await build({
  stdin: {
    contents: `
      export { World, SHARK_NODES, depthScale } from './vendor/ascii-sharks/world.ts';
      export { AsciiRenderer } from './vendor/ascii-sharks/renderer.ts';
      export { Seascape, REEF_SAND, REEF_ROCK, REEF_CORAL, REEF_KELP } from './vendor/ascii-sharks/seascape.ts';
      export { Painter } from './vendor/ascii-kanji-sharks/painter.js';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: 'esm',
})
const {
  World, SHARK_NODES, depthScale, AsciiRenderer, Seascape,
  REEF_SAND, REEF_ROCK, REEF_CORAL, REEF_KELP, Painter,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64')
)

test('Seascape builds perspective coral reefs around the periphery and generates traveling wind swells without interaction', () => {
  assert.equal(defaults.seascape, true)
  assert.equal(normalize({ seascape: false }).seascape, false)
  assert.equal(normalize({ seascape: 'yes' }).seascape, true)

  const sea = new Seascape()
  sea.resize(140, 60, 10, 15, 1400, 900)
  assert.ok(sea.reefCount > 120 && sea.reefCount < 140 * 60 * 0.16, `Reef stays atmospheric and sparse (got ${sea.reefCount})`)

  const kinds = new Set()
  let centerCount = 0
  let edgeCount = 0
  for (let k = 0; k < sea.reefCount; k++) {
    kinds.add(sea.reefKind[k])
    const x = sea.reefX[k]
    const y = sea.reefY[k]
    if (Math.abs(x - 700) < 220 && Math.abs(y - 468) < 90) centerCount++
    else edgeCount++
  }
  assert.ok(kinds.has(REEF_CORAL), 'Includes coral reef heads')
  assert.ok(kinds.has(REEF_ROCK), 'Includes reef limestone terraces')
  assert.ok(kinds.has(REEF_KELP), 'Includes swaying kelp/sea-fan fringes')
  assert.ok(kinds.has(REEF_SAND), 'Includes deep seabed sand contours')
  assert.ok(edgeCount > centerCount * 10, `Central composer clearing stays open (${centerCount} center vs ${edgeCount} periphery)`)

  // Ambient wind swells propagate continuously across the ocean with zero user input.
  sea.updateSwells(0, 'physics')
  const countT0 = sea.swellCount
  assert.ok(countT0 > 40, `Physics wind swells emit visible crests (got ${countT0})`)
  const snapshotT0 = [...sea.swellCells.subarray(0, Math.min(20, countT0))]

  sea.updateSwells(2.4, 'physics')
  assert.ok(sea.swellCount > 40)
  const snapshotT1 = [...sea.swellCells.subarray(0, Math.min(20, sea.swellCount))]
  assert.notDeepEqual(snapshotT0, snapshotT1, 'Wind swells travel smoothly over time')

  // Poetic mode emits sparser, calmer swells than physics mode.
  sea.updateSwells(2.4, 'poetic')
  assert.ok(sea.swellCount > 10 && sea.swellCount < countT0, `Poetic swells stay calmer (${sea.swellCount} < ${countT0})`)

  // Caustic sunlight sampling stays bounded in [0, 1].
  let maxCaustic = 0
  for (let x = 0; x < 1400; x += 40) {
    const c = sea.sampleCaustic(x, 300)
    assert.ok(c >= 0 && c <= 1)
    if (c > maxCaustic) maxCaustic = c
  }
  assert.ok(maxCaustic > 0.3, 'Traveling wind swells focus caustic light bands')
})

test('whales dive in 3D: depthScale shrinks projected spine and body area, with head-to-tail depth propagation', t => {
  assert.equal(depthScale(1), 1)
  assert.ok(depthScale(0.2) < 0.60 && depthScale(0.2) > 0.45, `Deep perspective scale shrinks visibly (${depthScale(0.2).toFixed(3)})`)

  const world = new World([{ kind: 'whale', size: 0.9 }], 0)
  world.resize(1200, 800, 8, 12)
  const whale = world.sharks[0]
  whale.hunger = 0

  // Measure initial surface projected spine length.
  const spineLen = (sh) => {
    let total = 0
    for (let k = 1; k < SHARK_NODES; k++) {
      total += Math.hypot(sh.nodes[k * 2] - sh.nodes[(k - 1) * 2], sh.nodes[k * 2 + 1] - sh.nodes[(k - 1) * 2 + 1])
    }
    return total
  }
  whale.depth = 0.96
  whale.nodeDepth.fill(0.96)
  for (let i = 0; i < 5; i++) world.step(1 / 60)
  const surfaceSpan = spineLen(whale)

  // Trigger a dive by tapping the whale's back.
  world.splash(whale.nodes[6], whale.nodes[7])
  assert.ok(whale.diveTimer > 3.5)

  // Mid-dive: pitch is negative and snout is already deeper than the trailing tail flukes!
  for (let i = 0; i < 28; i++) world.step(1 / 60)
  assert.ok(whale.pitch < -0.08, `Diving whale pitches nose-down (pitch=${whale.pitch.toFixed(3)})`)
  assert.ok(whale.nodeDepth[0] < whale.nodeDepth[SHARK_NODES - 1] - 0.04, `Head dives ahead of tail (${whale.nodeDepth[0].toFixed(2)} < ${whale.nodeDepth[SHARK_NODES - 1].toFixed(2)})`)

  // Continue deeper: projected 2D spine length shrinks noticeably due to 3D perspective & pitch foreshortening.
  for (let i = 0; i < 110; i++) world.step(1 / 60)
  const deepSpan = spineLen(whale)
  assert.ok(deepSpan < surfaceSpan * 0.78, `Diving whale shrinks in top-down projection (${deepSpan.toFixed(1)} < ${(surfaceSpan * 0.78).toFixed(1)})`)

  // Autonomous dive cycle: without any interaction, depth naturally oscillates between shallow and deep.
  whale.diveTimer = 0
  let minDepth = Infinity
  let maxDepth = -Infinity
  for (let i = 0; i < 1800; i++) {
    world.step(1 / 60)
    if (whale.depth < minDepth) minDepth = whale.depth
    if (whale.depth > maxDepth) maxDepth = whale.depth
  }
  assert.ok(maxDepth - minDepth > 0.35, `Autonomous 3D dive cycle spans deep and shallow water (min=${minDepth.toFixed(2)}, max=${maxDepth.toFixed(2)})`)

  // Rendered cell area shrinks when deep vs shallow.
  const ctx = new Proxy({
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

  const renderer = new AsciiRenderer(createCanvas(), true, 1, 0, 0, 'ascii')
  renderer.resize(1200, 800, 1)
  renderer.setTheme(true, 0, 0, '#4d6bfe', false, 'primary', 'physics', true)

  const placeAtDepth = (z) => {
    whale.depth = z
    whale.nodeDepth.fill(z)
    const seg = (whale.length / (SHARK_NODES - 1)) * depthScale(z)
    for (let k = 0; k < SHARK_NODES; k++) {
      whale.nodes[k * 2] = 600 - k * seg
      whale.nodes[k * 2 + 1] = 400
    }
    renderer.render(world, 1 / 30)
    return renderer.sharkCellCount
  }
  const shallowCells = placeAtDepth(0.98)
  const deepCells = placeAtDepth(0.22)
  assert.ok(deepCells < shallowCells * 0.48, `Deep whale occupies far fewer cells than surface whale (${deepCells} < ${(shallowCells * 0.48).toFixed(0)})`)
})

test('ASCII, Hanzi, and Kanji render ambient seabed reef and wind swells using bundled glyphs only', t => {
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

  const hanziSubset = new Set([...'水川汐沙浪海潮鲸深度求索鳍丿丨丶一目鱼鲤鲭鲱吻背尾 *·ノ二小氷永泳濤鮫鱗鱶鰓鰭、〜氵喰ガブッザバ鯨鰯鰊鯵鯖国'])
  const world = new World([], 0)
  world.resize(1200, 800, 10, 15)
  world.time = 1.8

  // ASCII with seascape=true draws reef & wind swells even with zero whales, fish, or interaction.
  const ascii = new AsciiRenderer(createCanvas(), true, 1, 0, 1, 'ascii')
  ascii.resize(1200, 800, 1)
  ascii.setTheme(true, 0, 1, '#4d6bfe', false, 'primary', 'physics', true)
  drawn.length = 0
  ascii.render(world, 1 / 30)
  assert.ok(drawn.some(g => ['Y', 'v', '*', '&', '%', '@'].includes(g)), 'ASCII draws coral reef glyphs')
  assert.ok(drawn.some(g => ['~', '=', '/', '\\', '-', '·'].includes(g)), 'ASCII draws wind swell glyphs')

  // Hanzi with seascape=true uses only bundled Whales Hanzi characters.
  const hanzi = new AsciiRenderer(createCanvas(), true, 1, 0, 1, 'hanzi')
  hanzi.resize(1200, 800, 1)
  hanzi.setTheme(true, 0, 1, '#4d6bfe', false, 'primary', 'physics', true)
  drawn.length = 0
  hanzi.render(world, 1 / 30)
  assert.ok(drawn.length > 100)
  for (const g of drawn) assert.ok(hanziSubset.has(g), `Hanzi glyph "${g}" must exist in bundled Whales Hanzi font`)

  // Kanji Painter with seascape=true draws coral/seabed & wind swells using bundled subset only.
  const painter = new Painter(createCanvas(), 1)
  painter.resize(1200, 800, 1)
  painter.setTheme(true, 0, 1, '#4d6bfe', 'primary', 'physics', true)
  painter.render(world, 1 / 30)
  assert.ok(painter.touched.length > 100)
  for (const idx of painter.touched) {
    assert.ok(hanziSubset.has(painter.glyph[idx]), `Kanji glyph "${painter.glyph[idx]}" must exist in bundled subset`)
  }
})
