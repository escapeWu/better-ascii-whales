import { OceanEngine } from '../vendor/ascii-sharks/engine.ts'
import monoFont from '../assets/fonts/whales-mono.woff'
import hanziFont from '../assets/fonts/whales-serif.woff'

/**
 * Hero-only ocean styles.
 * Mounted inside the official `conversation.hero.frame` HOC slot so the ocean
 * and composer glass exist only on the blank start screen and never attach
 * global DOM MutationObservers or render behind active Agent loop sessions.
 */
export const heroStyles = `
@font-face{font-family:"Whales Mono";src:url("${monoFont}") format("woff");font-style:normal;font-weight:600;font-display:swap}
@font-face{font-family:"Whales Hanzi";src:url("${hanziFont}") format("woff");font-style:normal;font-weight:400;font-display:swap}
.dsh-whales-scene{display:contents}
.dsh-whales-canvas{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:-1;display:block}
.dsh-whales-scene[data-whales-glass] [data-composer-card]{
  isolation:isolate;background:transparent;--dsw-specific-input-major:transparent;
  border-color:rgba(128,128,128,.20);box-shadow:0 12px 36px #0000000d,inset 0 1px 0 #ffffff80;
}
/* The filter lives on a pseudo-element so inline fixed menus retain their viewport anchor. */
.dsh-whales-scene[data-whales-glass] [data-composer-card]::before{
  content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;border-radius:inherit;
  background:rgba(255,255,255,var(--whales-glass-opacity));backdrop-filter:blur(var(--whales-blur));
  -webkit-backdrop-filter:blur(var(--whales-blur));
}
.dsh-whales-scene[data-whales-dark][data-whales-glass] [data-composer-card]::before{background:rgba(24,24,24,var(--whales-glass-opacity))}
.dsh-whales-scene[data-whales-dark][data-whales-glass] [data-composer-card]{border-color:#ffffff30;box-shadow:0 12px 36px #0003,inset 0 1px 0 #ffffff12}
@supports not (backdrop-filter:blur(1px)){
  .dsh-whales-scene[data-whales-glass] [data-composer-card]::before{background:rgba(255,255,255,.92)}
  .dsh-whales-scene[data-whales-dark][data-whales-glass] [data-composer-card]::before{background:rgba(24,24,24,.92)}
}`

export function resolveFontSpec(settings) {
  const hanzi = settings.glyphMode !== 'ascii'
  const localFont = settings.fontSource === 'local' ? (hanzi ? settings.hanziFont : settings.asciiFont).trim() : ''
  const fallback = hanzi ? '"Whales Hanzi", serif' : '"Whales Mono", monospace'
  const fontFamily = localFont ? `${JSON.stringify(localFont)}, ${fallback}` : fallback
  return { fontFamily, fontWeight: hanzi ? '400' : '600' }
}

export function createCanvasController() {
  let engine = undefined
  let activeCanvas = null
  let population = ''
  let appearance = ''

  function dispose() {
    if (engine) {
      engine.destroy()
      engine = undefined
    }
    activeCanvas = null
    population = ''
    appearance = ''
  }

  function sync(canvas, settings, dark) {
    if (!canvas || !settings.enabled) {
      dispose()
      return
    }
    const { fontFamily, fontWeight } = resolveFontSpec(settings)
    canvas.style.opacity = String(settings.opacity)
    canvas.style.fontFamily = fontFamily
    canvas.style.fontWeight = fontWeight

    const nextPopulation = `${settings.species}/${settings.count}/${settings.size}/${settings.gridScale}/${settings.fishCount}/${settings.glyphMode}/${fontFamily}`
    const nextAppearance = `${settings.bodySwing}/${settings.turnAgility}/${settings.tailFrequency}/${settings.speed}/${dark}/${settings.gridOpacity}/${settings.wake}/${settings.color}/${settings.colorfulShimmer}/${settings.eyeColor}/${settings.interactive}/${settings.renderMode}/${settings.seascape}`

    if (engine && (activeCanvas !== canvas || nextPopulation !== population)) {
      engine.destroy()
      engine = undefined
    }
    if (!engine) {
      const whales = Array.from({ length: settings.count }, (_, i) => ({
        kind: settings.species === 'orca' ? 'orca' : 'whale',
        size: settings.size * [1, .7, .84, .77, .65, .9][i % 6],
      }))
      engine = new OceanEngine(
        canvas, whales, settings.speed, dark, settings.gridScale, settings.gridOpacity,
        settings.fishCount, settings.wake, settings.color, settings.glyphMode,
        settings.colorfulShimmer, settings.eyeColor, settings.bodySwing, settings.turnAgility, settings.tailFrequency, settings.interactive, settings.renderMode, settings.seascape,
      )
      activeCanvas = canvas
      population = nextPopulation
      appearance = nextAppearance
    } else if (appearance !== nextAppearance) {
      engine.setAppearance(
        settings.speed, dark, settings.gridOpacity, settings.wake, settings.color,
        settings.colorfulShimmer, settings.eyeColor, settings.bodySwing, settings.turnAgility, settings.tailFrequency, settings.interactive, settings.renderMode, settings.seascape,
      )
      appearance = nextAppearance
    }
  }

  return { sync, dispose, get engine() { return engine } }
}
