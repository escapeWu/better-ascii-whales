/**
 * Draws the World as a grid of ASCII cells:
 *   1. a pure black cell grid
 *   2. a wake field that diffuses where things swim, lighting the dots cyan
 *   3. fish as minimal ASCII dashes, one per cell, glinting on hard turns
 *   4. sharks rasterised cell-by-cell with supersampled edges: grey blocks
 *      shaded by the light, dense glyphs, and shimmering accent colours
 */
import { cellSize } from "./cells";
import { GlyphSheet } from "./glyph-sheet";
import { clamp, hash3, smoothstep, TAU } from "./math";
import { PoeticField, type RenderMode } from "./poetic";
import { RippleField } from "./ripples";
import { REEF_CORAL, REEF_KELP, REEF_ROCK, REEF_SAND, Seascape } from "./seascape";
import { depthScale, SHARK_NODES, type Shark, type SharkKind, type World } from "./world";

import { humpback, orca, orcaPatch, orcaFlipper, humpbackFlipper, whaleFlukes, whaleSubsampleMayHit } from "./whales";

const ALPHA_LEVELS = 6;
const FISH_ALPHAS = [0.28, 0.42, 0.58, 0.74, 0.9];
const RIPPLE_ALPHAS = [0.32, 0.52, 0.74, 0.92];
const HANZI_RIPPLES = ["丶", "氵", "纹", "波", "涟", "漪"];
const POETIC_HANZI_ACCENTS = ["汐", "氵", "水", "浪", "潮"];
const REEF_SAND_ASCII = [".", ",", "_", "·"];
const REEF_ROCK_ASCII = [":", ";", "o", "m", "w", "^"];
const REEF_CORAL_ASCII = ["Y", "v", "*", "&", "%", "@"];
const REEF_KELP_ASCII = ["(", "{", "~", "}", ")"];
const REEF_SAND_HANZI = ["沙", "丶", "·", "、"];
const REEF_ROCK_HANZI = ["深", "沙", "小", "二"];
const REEF_CORAL_HANZI = ["小", "汐", "水", "沙"];
const REEF_KELP_HANZI = ["丿", "丨", "川", "ノ"];
const SWELL_ALPHAS_PHYSICS = [0.22, 0.36, 0.52, 0.70];
const SWELL_ALPHAS_POETIC = [0.16, 0.26, 0.38, 0.52];

// Dot colour classes: blue, green, red, pale; the last entry is the cyan wake.
const DOT_RGB: [number, number, number][] = [
  [77, 107, 254],
  [65, 91, 218],
  [110, 148, 255],
  [160, 186, 255],
  [88, 141, 255],
];
const DOT_BASE_ALPHA = [1, 1, 1, 1, 1];
const WAKE = DOT_RGB.length - 1;
const COLORFUL_ACCENTS = ["#e0892c", "#e03a32", "#b44ae0", "#33c8cc", "#3cb54a", "#3150e8", "#d9c14a"];

// Sparse glyphs on bright skin, dense glyphs in shadow, so the texture
// reinforces the shading instead of fighting it.
const GLYPHS = {
  ascii: { skin: ":;t%SX8#@", fin: "%;tS:", ridge: "@8%", edgeHeavy: ":;", edgeLight: ".',`", mark: "#%@", eye: "o", fish: "-" },
  hanzi: { skin: "水川汐沙浪海潮鲸深", fin: "鳍", ridge: "鳍", edgeHeavy: "丿丨", edgeLight: "丶一", mark: "鲸海潮", eye: "目", fish: "鱼鲤鲭鲱" },
};


const FLAG_BODY = 1;
const FLAG_EDGE = 2;
const FLAG_FIN = 3;
const FLAG_RIDGE = 4;
const FLAG_EYE = 5;
/** Dark skin markings: tiger bars, zebra-shark spots. */
const FLAG_MARK = 6;
const FLAG_WHITE = 7;

// Sub-cell sample offsets for anti-aliased silhouettes.
const SUBSAMPLES = [0.25, 0.3, 0.75, 0.3, 0.25, 0.72, 0.75, 0.72];

/** Classic top-down half-width at s ∈ [0, 1] (snout → tail), as a fraction of length. */
function classicHalfWidth(s: number) {
  if (s < 0.13) return 0.09 * Math.pow(Math.sin(((s / 0.13) * Math.PI) / 2), 0.95);
  if (s < 0.3) return 0.09 + 0.016 * smoothstep(0.13, 0.3, s);
  if (s < 0.84) return 0.019 + 0.087 * Math.pow(1 - (s - 0.3) / 0.54, 1.25);
  const k = (s - 0.84) / 0.16;
  return 0.019 * (1 - k) + 0.012 * Math.sin(k * Math.PI);
}

/** Body outline and fin layout per species. All values are fractions of length. */
interface SharkShape {
  halfWidth: (s: number) => number;
  /** Pectoral fin: leading root, trailing root, tip position along the body, and reach. */
  pectoral: [number, number, number, number];
  /** Notched (falcate) trailing edge on the pectorals. */
  falcate: boolean;
  /** Pelvic fins: leading root, trailing root, tip, reach. */
  pelvic: [number, number, number, number];
  /** Forked caudal fin reach, or 0 when the tail is a ribbon (zebra shark). */
  caudal: number;
  dorsal: [number, number];
  secondDorsal: [number, number];
  /**
   * Hammerheads' cephalofoil: half-span, how far its tips sweep back, its depth, and the
   * notch in the middle of the front edge. All fractions of length; absent for other sharks.
   */
  head?: { span: number; sweep: number; depth: number; notch: number };
  /** null when the eyes sit somewhere else (hammerhead: on the cephalofoil tips). */
  eye: [number, number] | null;
  gills: [number, number];
  /** Skin colour multipliers (r, g, b). */
  tint: [number, number, number];
}

const SHAPES: Record<SharkKind, SharkShape> = {
  // DSH adaptation: rounded whale head, broad back, long flippers and paired tail flukes.
  whale: humpback,
  orca,
  classic: {
    halfWidth: classicHalfWidth,
    pectoral: [0.15, 0.43, 0.55, 0.26],
    falcate: true,
    pelvic: [0.57, 0.65, 0.69, 0.085],
    caudal: 0.085,
    dorsal: [0.33, 0.47],
    secondDorsal: [0.71, 0.76],
    eye: [0.1, 0.14],
    gills: [0.19, 0.29],
    tint: [0.92, 0.97, 1.05],
  },
  // Slim neck under a wide, swept-back cephalofoil (drawn in sampleShark),
  // tall first dorsal, long upper tail lobe. Bronze-olive grey.
  hammerhead: {
    halfWidth: (s) => {
      if (s < 0.06) return 0.045;
      if (s < 0.3) return 0.045 + 0.061 * smoothstep(0.06, 0.3, s);
      return classicHalfWidth(s) * 0.92;
    },
    head: { span: 0.17, sweep: 0.035, depth: 0.09, notch: 0 },
    pectoral: [0.17, 0.4, 0.5, 0.22],
    falcate: true,
    pelvic: [0.56, 0.63, 0.67, 0.075],
    caudal: 0.11,
    dorsal: [0.28, 0.44],
    secondDorsal: [0.7, 0.74],
    eye: null,
    gills: [0.16, 0.26],
    tint: [0.96, 0.98, 0.9],
  },
  // Blunt, square snout on a heavy body; barred back. Warm grey-brown.
  tiger: {
    halfWidth: (s) => {
      if (s < 0.13) return 0.1 * Math.pow(Math.sin(((s / 0.13) * Math.PI) / 2), 0.45);
      if (s < 0.3) return 0.1 + 0.014 * smoothstep(0.13, 0.3, s);
      if (s < 0.84) return 0.019 + 0.095 * Math.pow(1 - (s - 0.3) / 0.54, 1.2);
      const k = (s - 0.84) / 0.16;
      return 0.019 * (1 - k) + 0.012 * Math.sin(k * Math.PI);
    },
    pectoral: [0.15, 0.42, 0.53, 0.25],
    falcate: true,
    pelvic: [0.57, 0.65, 0.69, 0.085],
    caudal: 0.095,
    dorsal: [0.33, 0.46],
    secondDorsal: [0.71, 0.75],
    eye: [0.08, 0.12],
    gills: [0.19, 0.28],
    tint: [1.02, 0.95, 0.84],
  },
  // Short rounded head, body done by half-length, then a long ribbon of a
  // tail fin. Broad rounded pectorals, spotted sandy skin.
  zebra: {
    halfWidth: (s) => {
      if (s < 0.1) return 0.075 * Math.pow(Math.sin(((s / 0.1) * Math.PI) / 2), 0.7);
      if (s < 0.28) return 0.075 + 0.025 * smoothstep(0.1, 0.28, s);
      if (s < 0.55) return 0.022 + 0.078 * Math.pow(1 - (s - 0.28) / 0.27, 1.1);
      const k = (s - 0.55) / 0.45;
      return 0.022 * (1 - k * k) + 0.012 * Math.sin(k * Math.PI);
    },
    pectoral: [0.12, 0.3, 0.36, 0.19],
    falcate: false,
    pelvic: [0.42, 0.48, 0.51, 0.065],
    caudal: 0,
    dorsal: [0.36, 0.44],
    secondDorsal: [0.49, 0.53],
    eye: [0.06, 0.09],
    gills: [0.13, 0.2],
    tint: [1.08, 0.97, 0.74],
  },
  // Great hammerhead: a broader, nearly straight-edged cephalofoil with a notch at the centre,
  // a towering sickle first dorsal (drawn long and bright from above), and a cooler slate skin.
  greathammer: {
    halfWidth: (s) => {
      if (s < 0.05) return 0.04;
      if (s < 0.3) return 0.04 + 0.07 * smoothstep(0.05, 0.3, s);
      return classicHalfWidth(s) * 0.95;
    },
    head: { span: 0.21, sweep: 0.006, depth: 0.085, notch: 0.014 },
    pectoral: [0.16, 0.38, 0.49, 0.24],
    falcate: true,
    pelvic: [0.55, 0.62, 0.67, 0.085],
    caudal: 0.13,
    dorsal: [0.24, 0.45],
    secondDorsal: [0.68, 0.74],
    eye: null,
    gills: [0.15, 0.25],
    tint: [0.86, 0.93, 1.02],
  },
  // Shortfin mako: a long conical snout, a torpedo body that narrows hard to the tail stalk,
  // and a tall crescent tail. Metallic indigo back.
  mako: {
    halfWidth: (s) => {
      if (s < 0.17) return 0.088 * Math.pow(Math.sin(((s / 0.17) * Math.PI) / 2), 1.5);
      if (s < 0.32) return 0.088 + 0.012 * smoothstep(0.17, 0.32, s);
      if (s < 0.86) return 0.014 + 0.086 * Math.pow(1 - (s - 0.32) / 0.54, 1.45);
      const k = (s - 0.86) / 0.14;
      return 0.014 * (1 - k) + 0.01 * Math.sin(k * Math.PI);
    },
    pectoral: [0.18, 0.4, 0.5, 0.21],
    falcate: true,
    pelvic: [0.58, 0.64, 0.68, 0.06],
    caudal: 0.13,
    dorsal: [0.34, 0.45],
    secondDorsal: [0.76, 0.79],
    eye: [0.11, 0.15],
    gills: [0.2, 0.3],
    tint: [0.78, 0.9, 1.2],
  },
  // Thresher: a compact body over the front half, then the upper tail lobe as a long whip
  // that's as long as the shark itself. Big eyes, long sickle pectorals, bronze-violet skin.
  thresher: {
    halfWidth: (s) => {
      if (s < 0.08) return 0.07 * Math.pow(Math.sin(((s / 0.08) * Math.PI) / 2), 0.75);
      if (s < 0.2) return 0.07 + 0.02 * smoothstep(0.08, 0.2, s);
      if (s < 0.48) return 0.012 + 0.078 * Math.pow(1 - (s - 0.2) / 0.28, 1.3);
      // The whip: thin, with a slight sickle swell before it tapers out.
      const k = (s - 0.48) / 0.52;
      return 0.012 * (1 - k) + 0.006 * Math.sin(k * Math.PI * 0.9) + 0.002;
    },
    pectoral: [0.12, 0.27, 0.36, 0.2],
    falcate: true,
    pelvic: [0.37, 0.41, 0.44, 0.045],
    caudal: 0,
    dorsal: [0.24, 0.32],
    secondDorsal: [0.45, 0.47],
    eye: [0.05, 0.1],
    gills: [0.11, 0.18],
    tint: [1.0, 0.9, 1.08],
  },
  // Nurse shark: a blunt, broad head, a heavy flattened body with both dorsals set far back,
  // rounded paddle pectorals, and a long low tail with no lower lobe. Tawny brown.
  nurse: {
    halfWidth: (s) => {
      if (s < 0.08) return 0.085 * Math.pow(Math.sin(((s / 0.08) * Math.PI) / 2), 0.4);
      if (s < 0.3) return 0.085 + 0.02 * smoothstep(0.08, 0.3, s);
      if (s < 0.72) return 0.022 + 0.083 * Math.pow(1 - (s - 0.3) / 0.42, 1.1);
      const k = (s - 0.72) / 0.28;
      return 0.022 * (1 - k * k) + 0.014 * Math.sin(k * Math.PI);
    },
    pectoral: [0.16, 0.34, 0.4, 0.17],
    falcate: false,
    pelvic: [0.45, 0.52, 0.55, 0.075],
    caudal: 0,
    dorsal: [0.5, 0.58],
    secondDorsal: [0.63, 0.69],
    eye: [0.05, 0.075],
    gills: [0.14, 0.22],
    tint: [1.1, 0.96, 0.76],
  },
};

const KINDS = Object.keys(SHAPES) as SharkKind[];

function inTriangle(
  px: number, py: number,
  ax: number, ay: number, bx: number, by: number, cx: number, cy: number,
) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** Visible dark-grey cell grid, snapped to device pixels. Shared with the sidebar backdrop. */
export function paintGrid(g: CanvasRenderingContext2D, W: number, H: number, cw: number, ch: number, dpr: number, dark = true, opacity = .05) {
  if (opacity === 0) return;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.strokeStyle = dark ? `rgba(140,165,255,${opacity})` : `rgba(77,107,254,${opacity})`;
  g.lineWidth = 1;
  g.beginPath();
  for (let c = 0; c <= Math.ceil(W / cw); c++) {
    const x = Math.round(c * cw * dpr) + 0.5;
    g.moveTo(x, 0);
    g.lineTo(x, H * dpr);
  }
  for (let r = 0; r <= Math.ceil(H / ch); r++) {
    const y = Math.round(r * ch * dpr) + 0.5;
    g.moveTo(0, y);
    g.lineTo(W * dpr, y);
  }
  g.stroke();
}

export class AsciiRenderer {
  bodySwing = 1;
  private ctx: CanvasRenderingContext2D;
  private bg: HTMLCanvasElement;
  private sheet: GlyphSheet | null = null;
  private useAtlas = false;
  private useCssGrid = false;
  private dpr = 1;
  private width = 0;
  private height = 0;
  private cw = 12;
  private ch = 18;
  private cols = 0;
  private rows = 0;
  private fontFamily = "ui-monospace, Menlo, monospace";
  private rgb = [77, 107, 254];
  private bodyColorLUT: string[] = new Array(256);
  private eyeColor = '';
  private accents: string[] = [];

  private energy = new Float32Array(0);
  private energyTmp = new Float32Array(0);
  private heat = new Float32Array(0);
  private hasEnergy = false;
  private hasHeat = false;
  private wakeCells: number[] = [];
  private wakeBuckets: number[][] = Array.from({ length: ALPHA_LEVELS }, () => []);
  private wakeStyles: string[] = [];
  private ripples = new RippleField();
  private poetic = new PoeticField();
  private seascape = new Seascape();
  private seascapeEnabled = false;
  private renderMode: RenderMode = "physics";
  private rippleStamp = new Uint32Array(0);
  private rippleGlow = new Uint8Array(0);
  private rippleFrame = 0;
  private rippleStyles: string[] = [];
  private rippleOverStyles: string[] = [];
  private rippleWaterCell: number[] = [];
  private rippleWaterChar: string[] = [];
  private rippleWaterStyle: string[] = [];
  private rippleOverCell: number[] = [];
  private rippleOverChar: string[] = [];
  private rippleOverStyle: string[] = [];
  private swellStyles: string[] = [];
  private swellOverStyles: string[] = [];
  private swellWaterCell: number[] = [];
  private swellWaterChar: string[] = [];
  private swellWaterStyle: string[] = [];
  private swellOverCell: number[] = [];
  private swellOverChar: string[] = [];
  private swellOverStyle: string[] = [];
  private reefSandStyles: string[] = [];
  private reefRockStyles: string[] = [];
  private reefCoralStyles: string[] = [];
  private reefKelpStyles: string[] = [];
  private shadowStyle = "rgba(4,10,24,0.22)";
  private deepGlyphLight = "rgba(176,198,236,0.72)";
  private deepGlyphDark = "rgba(38,52,82,0.72)";
  private shadowCells: number[] = [];
  private shadowStamp = new Uint32Array(0);
  private shadowFrame = 0;

  private sharkFlag = new Uint8Array(0);
  private sharkShade = new Float32Array(0);
  private sharkKey = new Uint32Array(0);
  private sharkDepth = new Float32Array(0);
  private sharkKind = new Uint8Array(0);
  private sharkGlyph = new Uint16Array(0);
  private sharkCells = new Int32Array(0);
  private sharkCellStamp = new Uint32Array(0);
  private sharkCellCount = 0;
  private sharkFrame = 0;
  /** Cells darkened by a shark's shadow on the seabed. */
  private sharkShadow = new Uint8Array(0);
  private spine = new Float32Array(SHARK_NODES * 2);
  private nodeDepthBuf = new Float32Array(SHARK_NODES).fill(1);
  private nodeScaleBuf = new Float32Array(SHARK_NODES).fill(1);
  private hitDepth = 1;
  private arc = new Float32Array(SHARK_NODES);
  private arcTotal = 1;
  private segAx = new Float32Array(SHARK_NODES - 1);
  private segAy = new Float32Array(SHARK_NODES - 1);
  private segSx = new Float32Array(SHARK_NODES - 1);
  private segSy = new Float32Array(SHARK_NODES - 1);
  private segInvLen2 = new Float32Array(SHARK_NODES - 1);
  private segLen = new Float32Array(SHARK_NODES - 1);
  private segInvLen = new Float32Array(SHARK_NODES - 1);
  private segMinX = new Float32Array(SHARK_NODES - 1);
  private segMaxX = new Float32Array(SHARK_NODES - 1);
  private segMinY = new Float32Array(SHARK_NODES - 1);
  private segMaxY = new Float32Array(SHARK_NODES - 1);
  private rowMinC = new Int32Array(0);
  private rowMaxC = new Int32Array(0);
  private hitBestK = 0;
  private shape = SHAPES.classic;
  private sharkId = 0;
  private finTipLeft = 0;
  private finTipRight = 0;
  // Scratch outputs of sampleShark(), to avoid allocating per sample.
  private hitFlag = 0;
  private hitShade = 0;
  private hitS = 0;
  private hitV = 0;
  private hitDist = 0;
  private hitW = 0;
  private hitInBody = false;

  /** Cells holding a fish this frame (frame stamp); dots skip them. */
  private fishStamp = new Uint32Array(0);
  private frameId = 0;
  /** Fish cells bucketed by brightness, so each bucket is one fillStyle. */
  private fishBuckets: number[][] = FISH_ALPHAS.map(() => []);
  private fishStyles = FISH_ALPHAS.map((a) => `rgba(230,238,255,${a})`);
  /** Background block buckets for batched fillRect in atlas mode (64 quantized levels + 3 special colors). */
  private rectBuckets: number[][] = Array.from({ length: 67 }, () => []);
  private rectBucketStyles: string[] = new Array(67);
  /** Deferred glyph draw queue for atlas mode pass 2. */
  private glyphQueueCell: number[] = [];
  private glyphQueueChar: string[] = [];
  private glyphQueueColor: string[] = [];

  constructor(private canvas: HTMLCanvasElement, private dark = false, private gridScale = 1, private gridOpacity = .05, private wake = 1, private glyphMode: 'ascii' | 'hanzi' = 'ascii') {
    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    this.bg = document.createElement("canvas");
    this.useCssGrid = typeof (canvas as { style?: unknown }).style === "object" && (canvas as { style?: unknown }).style !== null;
    this.useAtlas = typeof HTMLCanvasElement !== "undefined" && canvas instanceof HTMLCanvasElement && ctx.canvas === canvas && typeof ctx.drawImage === "function";
    if (this.useAtlas) {
      this.sheet = new GlyphSheet(this.glyphMode === 'hanzi' ? 400 : 600, 0.74, this.fontFamily, false);
    }

    this.setTheme(dark);
  }

  dispose() {
    this.sheet?.dispose();
    this.bg.width = 0;
    this.bg.height = 0;
    if (this.useCssGrid) {
      this.canvas.style.backgroundImage = "";
      this.canvas.style.backgroundSize = "";
    }
    this.canvas.width = 0;
    this.canvas.height = 0;
  }

  get cellWidth() {
    return this.cw;
  }

  get cellHeight() {
    return this.ch;
  }

  setFontFamily(family: string) {
    if (family) {
      this.fontFamily = family;
      this.sheet?.setFamily(family);
    }
  }

  setTheme(dark: boolean, gridOpacity = this.gridOpacity, wake = this.wake, color?: string, colorfulShimmer = false, eyeColor: 'primary' | 'black' | 'white' = 'primary', renderMode: RenderMode = this.renderMode, seascape = this.seascapeEnabled) {
    this.dark = dark;
    this.gridOpacity = gridOpacity;
    this.wake = wake;
    this.seascapeEnabled = seascape;
    if (renderMode !== this.renderMode) {
      this.renderMode = renderMode;
      this.ripples.clear();
      this.poetic.clear();
      if (renderMode === "poetic") {
        this.energy.fill(0);
        this.hasEnergy = false;
        this.wakeCells.length = 0;
      }
    }
    if (color) this.rgb = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
    for (let level = 0; level < 256; level++) {
      const light = clamp((level - 120) / (level < 120 ? 120 : 135), -1, 1);
      this.bodyColorLUT[level] = `rgb(${Math.round(light < 0 ? this.rgb[0] * (1 + light) : this.rgb[0] + (255 - this.rgb[0]) * light)},${Math.round(light < 0 ? this.rgb[1] * (1 + light) : this.rgb[1] + (255 - this.rgb[1]) * light)},${Math.round(light < 0 ? this.rgb[2] * (1 + light) : this.rgb[2] + (255 - this.rgb[2]) * light)})`;
    }
    for (let b = 0; b < 64; b++) {
      this.rectBucketStyles[b] = this.bodyColorLUT[Math.min(255, b * 4 + 2)];
    }
    this.rectBucketStyles[64] = '#f5f5f0';
    this.rectBucketStyles[65] = '#000000';
    this.rectBucketStyles[66] = '#ffffff';
    this.eyeColor = eyeColor === 'primary' ? '' : eyeColor === 'black' ? '#000000' : '#ffffff';
    const fish = this.rgb.map(c => Math.round(dark ? c * .6 + 102 : c * .7));
    this.fishStyles = FISH_ALPHAS.map(a => `rgba(${fish.join(',')},${a})`);
    this.accents = colorfulShimmer ? COLORFUL_ACCENTS : [0, .2, .6, -.1, .35, -.2, .5].map(lift => `rgb(${this.rgb.map(c => Math.round(lift >= 0 ? c + (255 - c) * lift : c * (1 + lift))).join(',')})`);
    this.wakeStyles = [];
    for (let l = 0; l < ALPHA_LEVELS; l++) {
      const a = (DOT_BASE_ALPHA[WAKE] * (l + 1)) / ALPHA_LEVELS;
      this.wakeStyles.push(`rgba(${fish.join(',')},${a.toFixed(3)})`);
    }
    const rippleRgb = this.rgb.map(c => Math.round(dark ? Math.min(255, c * 0.5 + 145) : c * 0.78));
    this.rippleStyles = RIPPLE_ALPHAS.map(a => `rgba(${rippleRgb.join(',')},${a.toFixed(2)})`);
    this.rippleOverStyles = RIPPLE_ALPHAS.map(a => `rgba(${rippleRgb.join(',')},${(a * 0.65).toFixed(2)})`);

    // Ambient wind swells & underwater coral reef palettes harmonized with selected ocean color.
    const swellAlphas = this.renderMode === "poetic" ? SWELL_ALPHAS_POETIC : SWELL_ALPHAS_PHYSICS;
    const swellRgb = dark
      ? [Math.round(this.rgb[0] * 0.35 + 150), Math.round(this.rgb[1] * 0.35 + 162), Math.round(Math.min(255, this.rgb[2] * 0.35 + 180))]
      : [Math.round(this.rgb[0] * 0.65 + 24), Math.round(this.rgb[1] * 0.68 + 28), Math.round(this.rgb[2] * 0.72 + 34)];
    this.swellStyles = swellAlphas.map(a => `rgba(${swellRgb.join(',')},${a.toFixed(2)})`);
    this.swellOverStyles = swellAlphas.map(a => `rgba(${swellRgb.join(',')},${(a * 0.72).toFixed(2)})`);

    // Perspective seabed / coral reef tones: muted by water depth so whales & composer stay foreground.
    const sandRgb = dark
      ? [Math.round(this.rgb[0] * 0.35 + 54), Math.round(this.rgb[1] * 0.42 + 68), Math.round(this.rgb[2] * 0.45 + 88)]
      : [Math.round(this.rgb[0] * 0.45 + 68), Math.round(this.rgb[1] * 0.48 + 76), Math.round(this.rgb[2] * 0.52 + 86)];
    const rockRgb = dark
      ? [Math.round(this.rgb[0] * 0.38 + 46), Math.round(this.rgb[1] * 0.46 + 76), Math.round(this.rgb[2] * 0.48 + 94)]
      : [Math.round(this.rgb[0] * 0.42 + 46), Math.round(this.rgb[1] * 0.48 + 64), Math.round(this.rgb[2] * 0.50 + 78)];
    // Living coral carries a soft submerged warm-teal/terracotta note blended with ocean blue.
    const coralRgb = dark
      ? [Math.round(this.rgb[0] * 0.30 + 132), Math.round(this.rgb[1] * 0.34 + 92), Math.round(this.rgb[2] * 0.32 + 108)]
      : [Math.round(this.rgb[0] * 0.32 + 128), Math.round(this.rgb[1] * 0.34 + 72), Math.round(this.rgb[2] * 0.34 + 86)];
    const kelpRgb = dark
      ? [Math.round(this.rgb[0] * 0.22 + 44), Math.round(this.rgb[1] * 0.36 + 116), Math.round(this.rgb[2] * 0.34 + 104)]
      : [Math.round(this.rgb[0] * 0.24 + 34), Math.round(this.rgb[1] * 0.38 + 92), Math.round(this.rgb[2] * 0.34 + 82)];
    const poeticDim = this.renderMode === "poetic" ? 0.78 : 1;
    this.reefSandStyles = [0.13, 0.20, 0.28].map(a => `rgba(${sandRgb.join(',')},${(a * poeticDim).toFixed(2)})`);
    this.reefRockStyles = [0.18, 0.26, 0.36, 0.46].map(a => `rgba(${rockRgb.join(',')},${(a * poeticDim).toFixed(2)})`);
    this.reefCoralStyles = [0.24, 0.35, 0.48, 0.62].map(a => `rgba(${coralRgb.join(',')},${(a * poeticDim).toFixed(2)})`);
    this.reefKelpStyles = [0.22, 0.34, 0.48].map(a => `rgba(${kelpRgb.join(',')},${(a * poeticDim).toFixed(2)})`);

    this.shadowStyle = dark ? "rgba(0,2,10,0.52)" : "rgba(18,34,68,0.16)";
    this.deepGlyphLight = `rgba(${Math.round(this.rgb[0] * 0.35 + 142)},${Math.round(this.rgb[1] * 0.35 + 158)},${Math.round(Math.min(255, this.rgb[2] * 0.35 + 178))},0.80)`;
    this.deepGlyphDark = `rgba(${Math.round(this.rgb[0] * 0.22 + 18)},${Math.round(this.rgb[1] * 0.24 + 26)},${Math.round(this.rgb[2] * 0.28 + 42)},0.78)`;

    if (wake <= 0) {
      this.ripples.clear();
      this.poetic.clear();
    }
    this.paintBackground();
  }

  private bodyColor(level: number) {
    // Preserve upstream contrast from black to white, with the selected color at level 120.
    return this.bodyColorLUT[clamp(Math.round(level), 0, 255)];
  }

  resize(width: number, height: number, dpr: number) {
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    [this.cw, this.ch] = cellSize(this.gridScale, this.glyphMode === 'hanzi');
    this.cols = Math.ceil(width / this.cw);
    this.rows = Math.ceil(height / this.ch);

    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    if (!this.useCssGrid && this.gridOpacity > 0) {
      this.bg.width = this.canvas.width;
      this.bg.height = this.canvas.height;
    } else {
      this.bg.width = 0;
      this.bg.height = 0;
    }
    this.sheet?.configure(this.cw * dpr, this.ch * dpr, dpr, Math.max(1, Math.round((this.cw - 1) * dpr)));

    const n = this.cols * this.rows;
    this.energy = new Float32Array(n);
    this.energyTmp = new Float32Array(n);
    this.heat = new Float32Array(n);
    this.hasEnergy = false;
    this.hasHeat = false;
    this.wakeCells.length = 0;
    this.sharkFlag = new Uint8Array(n);
    this.sharkShade = new Float32Array(n);
    this.sharkKey = new Uint32Array(n);
    this.sharkDepth = new Float32Array(n);
    this.sharkKind = new Uint8Array(n);
    this.sharkGlyph = new Uint16Array(n);
    this.sharkCells = new Int32Array(n);
    this.sharkCellStamp = new Uint32Array(n);
    this.sharkCellCount = 0;
    this.sharkShadow = new Uint8Array(n);
    this.shadowStamp = new Uint32Array(n);
    this.shadowFrame = 0;
    this.shadowCells.length = 0;
    this.fishStamp = new Uint32Array(n);
    this.rippleStamp = new Uint32Array(n);
    this.rippleGlow = new Uint8Array(n);
    this.rippleFrame = 0;
    this.ripples.resize(width, height);
    this.poetic.resize(width, height);
    this.seascape.resize(this.cols, this.rows, this.cw, this.ch, width, height);
    this.rowMinC = new Int32Array(this.rows);
    this.rowMaxC = new Int32Array(this.rows);

    this.paintBackground();
  }

  private paintBackground() {
    if (this.useCssGrid) {
      this.bg.width = 0;
      this.bg.height = 0;
      if (this.gridOpacity === 0 || this.cols === 0) {
        this.canvas.style.backgroundImage = "";
        this.canvas.style.backgroundSize = "";
      } else {
        const stroke = this.dark ? `rgba(140,165,255,${this.gridOpacity})` : `rgba(77,107,254,${this.gridOpacity})`;
        const px = 1 / (this.dpr || 1);
        this.canvas.style.backgroundImage = `linear-gradient(to right, ${stroke} ${px}px, transparent ${px}px), linear-gradient(to bottom, ${stroke} ${px}px, transparent ${px}px)`;
        this.canvas.style.backgroundSize = `${this.cw}px ${this.ch}px`;
      }
      return;
    }
    if (this.gridOpacity === 0) {
      this.bg.width = 0;
      this.bg.height = 0;
      return;
    }
    this.bg.width = this.canvas.width;
    this.bg.height = this.canvas.height;
    const g = this.bg.getContext("2d");
    if (!g) return;
    const { width: W, height: H, dpr, cw, ch } = this;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    paintGrid(g, W, H, cw, ch, dpr, this.dark, this.gridOpacity);
  }

  render(world: World, dt: number) {
    const { ctx, dpr, cols, ch } = this;
    if (cols === 0) return;
    const t = world.time;

    this.consumeEvents(world);
    this.rasterizeSharks(world.sharks, t);
    if (this.seascapeEnabled) {
      this.seascape.updateSwells(t, this.renderMode);
    }
    if (this.wake > 0) {
      if (this.renderMode === "poetic") {
        this.poetic.step(dt);
      } else {
        this.depositWake(world);
        this.ripples.step(dt, 0.06);
      }
    }
    this.diffuse(dt);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.useCssGrid && this.gridOpacity > 0 && this.bg.width > 0) {
      ctx.drawImage(this.bg, 0, 0);
    }

    this.markFish(world);
    if (this.seascapeEnabled && this.seascape.swellCount > 0) {
      this.collectSwells();
    } else {
      this.swellWaterCell.length = 0;
      this.swellOverCell.length = 0;
    }
    if (this.wake > 0 && this.renderMode === "poetic" && this.poetic.active) {
      this.collectPoeticRipples();
    } else if (this.wake > 0 && this.renderMode === "physics" && this.ripples.active) {
      this.collectRipples();
    } else {
      this.rippleWaterCell.length = 0;
      this.rippleOverCell.length = 0;
    }

    if (this.useAtlas && this.sheet) {
      if (this.seascapeEnabled && this.seascape.reefCount > 0) this.drawSeabedAtlas(t);
      if (this.seascapeEnabled && this.shadowCells.length > 0) this.drawShadowsAtlas();
      if (this.wake > 0 && this.wakeCells.length > 0) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.drawDots();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
      }
      if (this.swellWaterCell.length > 0) this.drawRipplesAtlas(this.swellWaterCell, this.swellWaterChar, this.swellWaterStyle);
      if (this.rippleWaterCell.length > 0) this.drawRipplesAtlas(this.rippleWaterCell, this.rippleWaterChar, this.rippleWaterStyle);
      if (this.hasHeat) this.drawHeatAtlas();
      this.drawFishAtlas();
      this.drawSharksAtlas(t);
      if (this.swellOverCell.length > 0) this.drawRipplesAtlas(this.swellOverCell, this.swellOverChar, this.swellOverStyle);
      if (this.rippleOverCell.length > 0) this.drawRipplesAtlas(this.rippleOverCell, this.rippleOverChar, this.rippleOverStyle);
    } else {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (this.seascapeEnabled && this.shadowCells.length > 0) this.drawShadows();
      if (this.wake > 0 && this.wakeCells.length > 0) this.drawDots();

      ctx.font = `${this.glyphMode === 'hanzi' ? 400 : 600} ${Math.round(ch * 0.74)}px ${this.fontFamily}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      if (this.seascapeEnabled && this.seascape.reefCount > 0) this.drawSeabed(t);
      if (this.swellWaterCell.length > 0) this.drawRipples(this.swellWaterCell, this.swellWaterChar, this.swellWaterStyle);
      if (this.rippleWaterCell.length > 0) this.drawRipples(this.rippleWaterCell, this.rippleWaterChar, this.rippleWaterStyle);
      if (this.hasHeat) this.drawHeat();
      this.drawFish();
      this.drawSharks(t);
      if (this.swellOverCell.length > 0) this.drawRipples(this.swellOverCell, this.swellOverChar, this.swellOverStyle);
      if (this.rippleOverCell.length > 0) this.drawRipples(this.rippleOverCell, this.rippleOverChar, this.rippleOverStyle);
    }
  }

  // ── simulation → field ──────────────────────────────────────────────

  private cellIndex(x: number, y: number) {
    const c = Math.floor(x / this.cw);
    const r = Math.floor(y / this.ch);
    if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) return -1;
    return r * this.cols + c;
  }

  private stamp(field: Float32Array, x: number, y: number, radius: number, amount: number) {
    const c0 = Math.floor(x / this.cw);
    const r0 = Math.floor(y / this.ch);
    for (let r = r0 - radius; r <= r0 + radius; r++) {
      for (let c = c0 - radius; c <= c0 + radius; c++) {
        if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) continue;
        const d = Math.hypot(c - c0, (r - r0) * 1.4);
        if (d > radius + 0.5) continue;
        const i = r * this.cols + c;
        field[i] = Math.min(1.6, field[i] + amount * (1 - d / (radius + 1)));
      }
    }
  }

  private consumeEvents(world: World) {
    const poeticMode = this.renderMode === "poetic";
    for (const e of world.events) {
      if (e.kind === "eat") {
        this.stamp(this.heat, e.x, e.y, 2, 1);
        this.hasHeat = true;
        if (this.wake > 0) {
          if (poeticMode) {
            this.poetic.whisper(e.x, e.y, 0.55, true);
          } else {
            this.stamp(this.energy, e.x, e.y, 3, 0.9);
            this.hasEnergy = true;
            this.ripples.impulse(e.x, e.y, 30, 0.85);
          }
        }
      } else if (this.wake > 0) {
        if (poeticMode) {
          if (e.kind === "splash") {
            this.poetic.stone(e.x, e.y, clamp((e.strength ?? 1.35) / 1.45, 0.5, 1.15));
          } else if (e.kind === "dive") {
            if ((e.strength ?? 1) >= 0.95) this.poetic.diveHalo(e.x, e.y, e.strength ?? 0.95);
            else this.poetic.whisper(e.x, e.y, 0.36, true);
          } else if (e.kind === "drag") {
            this.poetic.skim(e.x0 ?? e.x, e.y0 ?? e.y, e.x, e.y, e.strength ?? 0.55);
          } else if (e.kind === "ripple") {
            this.poetic.whisper(e.x, e.y, e.strength ?? 0.42, false);
          }
        } else if (e.kind === "splash") {
          this.stamp(this.energy, e.x, e.y, 6, 1.4);
          this.hasEnergy = true;
          this.ripples.impulse(e.x, e.y, e.radius ?? 42, e.strength ?? 1.35);
        } else if (e.kind === "dive") {
          this.stamp(this.energy, e.x, e.y, 4, 0.9);
          this.hasEnergy = true;
          this.ripples.impulse(e.x, e.y, e.radius ?? 34, e.strength ?? 0.95);
        } else if (e.kind === "drag") {
          this.ripples.stroke(e.x0 ?? e.x, e.y0 ?? e.y, e.x, e.y, e.radius ?? 26, e.strength ?? 0.65);
        } else if (e.kind === "ripple") {
          this.ripples.impulse(e.x, e.y, e.radius ?? 26, e.strength ?? 0.45);
        }
      }
    }
    world.events.length = 0;
  }

  private depositWake(world: World) {
    const { energy } = this;
    let deposited = false;
    for (const f of world.fish) {
      if (!f.alive) continue;
      const i = this.cellIndex(f.x, f.y);
      if (i >= 0) {
        energy[i] = Math.min(1.6, energy[i] + 0.012 + f.alarm * 0.03);
        deposited = true;
      }
    }
    for (const sh of world.sharks) {
      // The tail sweeps the most water.
      for (let k = SHARK_NODES - 6; k < SHARK_NODES; k++) {
        const i = this.cellIndex(sh.nodes[k * 2], sh.nodes[k * 2 + 1]);
        if (i >= 0) {
          energy[i] = Math.min(1.6, energy[i] + 0.05 + sh.speed * 0.0012);
          deposited = true;
        }
      }
    }
    if (world.pointer.active) {
      this.stamp(energy, world.pointer.x, world.pointer.y, 1, 0.08);
      deposited = true;
    }
    if (deposited) this.hasEnergy = true;
  }

  /** Blur + decay so wakes spread out like ripples and fade. */
  private diffuse(dt: number) {
    this.wakeCells.length = 0;
    if (this.renderMode === "physics" && this.wake > 0 && this.hasEnergy) {
      const { cols, rows, energy, energyTmp: tmp, wake } = this;
      const factor = 0.125 * Math.exp(-dt * 1.5);
      const wakeThreshold = 0.45 / wake;
      let anyEnergy = false;
      for (let r = 0; r < rows; r++) {
        const rowOff = r * cols;
        const upOff = r > 0 ? rowOff - cols : rowOff;
        const dnOff = r < rows - 1 ? rowOff + cols : rowOff;
        for (let c = 0; c < cols; c++) {
          const i = rowOff + c;
          const e = energy[i];
          const l = c > 0 ? energy[i - 1] : e;
          const rt = c < cols - 1 ? energy[i + 1] : e;
          const u = energy[upOff + c];
          const d = energy[dnOff + c];
          const v = (e * 4 + l + rt + u + d) * factor;
          if (v > 1e-4) {
            tmp[i] = v;
            anyEnergy = true;
            if (v > wakeThreshold) this.wakeCells.push(i);
          } else {
            tmp[i] = 0;
          }
        }
      }
      this.energy = tmp;
      this.energyTmp = energy;
      this.hasEnergy = anyEnergy;
    }
    if (this.hasHeat) {
      const { heat } = this;
      const heatDecay = Math.exp(-dt * 2.2);
      let anyHeat = false;
      for (let i = 0; i < heat.length; i++) {
        const h = heat[i];
        if (h === 0) continue;
        const nextH = h * heatDecay;
        if (nextH >= 0.01) {
          heat[i] = nextH;
          anyHeat = true;
        } else {
          heat[i] = 0;
        }
      }
      this.hasHeat = anyHeat;
    }
  }

  // ── sharks ──────────────────────────────────────────────────────────

  private prepareSpineSegments() {
    const { spine, segAx, segAy, segSx, segSy, segInvLen2, segLen, segInvLen, segMinX, segMaxX, segMinY, segMaxY } = this;
    for (let k = 0; k < SHARK_NODES - 1; k++) {
      const ax = spine[k * 2];
      const ay = spine[k * 2 + 1];
      const bx = spine[(k + 1) * 2];
      const by = spine[(k + 1) * 2 + 1];
      const sx = bx - ax;
      const sy = by - ay;
      const len2 = sx * sx + sy * sy || 1;
      const len = Math.sqrt(len2);
      segAx[k] = ax;
      segAy[k] = ay;
      segSx[k] = sx;
      segSy[k] = sy;
      segInvLen2[k] = 1 / len2;
      segLen[k] = len;
      segInvLen[k] = 1 / len;
      segMinX[k] = ax < bx ? ax : bx;
      segMaxX[k] = ax > bx ? ax : bx;
      segMinY[k] = ay < by ? ay : by;
      segMaxY[k] = ay > by ? ay : by;
    }
  }

  /**
   * Classify one point against the current shark (spine/arc already built).
   * Body coordinates: s along the spine (0 snout → 1 tail), v across it.
   * Writes hit* fields and returns whether the point is on the shark.
   */
  private sampleShark(px: number, py: number, L: number) {
    this.prepareSpineSegments();
    return this.sampleSharkFast(px, py, L, 0, SHARK_NODES - 2, -1, Infinity);
  }

  private sampleSharkFast(px: number, py: number, L: number, kStart: number, kEnd: number, hintK: number, rejectDist2: number) {
    const { segAx, segAy, segSx, segSy, segInvLen2, segLen, segInvLen, segMinX, segMaxX, segMinY, segMaxY, arc } = this;
    let best = Infinity;
    let bestK = kStart;
    let bestU = 0;

    // Warm-start with spatially coherent hint segment so AABB bounds prune ~75% of other segments.
    if (hintK >= kStart && hintK <= kEnd) {
      const dxp = px - segAx[hintK];
      const dyp = py - segAy[hintK];
      const sx = segSx[hintK];
      const sy = segSy[hintK];
      let u = (dxp * sx + dyp * sy) * segInvLen2[hintK];
      if (u < 0) u = 0;
      else if (u > 1) u = 1;
      const rx = dxp - sx * u;
      const ry = dyp - sy * u;
      best = rx * rx + ry * ry;
      bestK = hintK;
      bestU = u;
    }

    for (let k = kStart; k <= kEnd; k++) {
      if (k === hintK) continue;
      // Lower bound on squared distance to segment AABB.
      let ex = 0;
      if (px < segMinX[k]) ex = segMinX[k] - px;
      else if (px > segMaxX[k]) ex = px - segMaxX[k];
      const ex2 = ex * ex;
      if (ex2 >= best) continue;
      let ey = 0;
      if (py < segMinY[k]) ey = segMinY[k] - py;
      else if (py > segMaxY[k]) ey = py - segMaxY[k];
      if (ex2 + ey * ey >= best) continue;

      const dxp = px - segAx[k];
      const dyp = py - segAy[k];
      const sx = segSx[k];
      const sy = segSy[k];
      let u = (dxp * sx + dyp * sy) * segInvLen2[k];
      if (u < 0) u = 0;
      else if (u > 1) u = 1;
      const rx = dxp - sx * u;
      const ry = dyp - sy * u;
      const d2 = rx * rx + ry * ry;
      if (d2 < best) {
        best = d2;
        bestK = k;
        bestU = u;
      }
    }

    this.hitBestK = bestK;
    if (best > rejectDist2) {
      this.hitDist = Infinity;
      this.hitInBody = false;
      return false;
    }

    const a = Math.sqrt(best);
    const sx = segSx[bestK];
    const sy = segSy[bestK];
    const invLen = segInvLen[bestK];
    const s = (arc[bestK] + bestU * segLen[bestK]) / this.arcTotal;
    const bestSign = sx * (py - segAy[bestK]) - sy * (px - segAx[bestK]) >= 0 ? 1 : -1;
    const bestNx = -sy * invLen * bestSign;
    const bestNy = sx * invLen * bestSign;

    // Interpolate 3D depth & perspective scale along the spine segment so a diving
    // whale narrows head-first and tapers smoothly into the depths.
    const zLocal = this.nodeDepthBuf[bestK] + (this.nodeDepthBuf[bestK + 1] - this.nodeDepthBuf[bestK]) * bestU;
    const scaleLocal = this.nodeScaleBuf[bestK] + (this.nodeScaleBuf[bestK + 1] - this.nodeScaleBuf[bestK]) * bestU;
    const effL = L * scaleLocal;
    this.hitDepth = zLocal;

    const u = s * effL;
    const shape = this.shape;
    const w = shape.halfWidth(s) * effL;
    this.hitDist = a;
    this.hitS = s;
    this.hitV = a * bestSign;
    this.hitW = w;
    this.hitInBody = false;

    const head = shape.head;
    if (head && u < effL * (head.sweep + head.depth + head.notch)) {
      const span = effL * head.span;
      const r = a / span;
      const front = effL * head.sweep * r * r + effL * head.notch * Math.max(0, 1 - r / 0.14);
      const depth = effL * head.depth * (1 - 0.2 * r * r * r * r);
      if (r <= 1 && u >= front && u <= front + depth) {
        this.hitFlag = r > 0.84 ? FLAG_EYE : FLAG_BODY;
        this.hitShade = r > 0.84 ? 0 : 0.62 - 0.2 * r + (u < front + effL * 0.012 ? 0.1 : 0);
        return true;
      }
    }

    if (a <= w && ((shape !== humpback && shape !== orca) || s <= .945)) {
      this.hitInBody = true;
      const across = a / (w || 1);
      // Rounded back lit from the top-left; flanks fall off into shadow.
      const facing = (bestNx * -0.6 + bestNy * -0.8) * across;
      let shade = 0.58 - across * across * 0.42 + facing * 0.26;
      let flag = FLAG_BODY;
      if (s > shape.dorsal[0] && s < shape.dorsal[1] && across < 0.3) {
        // First dorsal fin, catching the light.
        flag = FLAG_RIDGE;
        shade = 1;
      } else if (s > shape.secondDorsal[0] && s < shape.secondDorsal[1] && across < 0.4) {
        shade = Math.max(shade, 0.82);
      } else if (shape.eye && s > shape.eye[0] && s < shape.eye[1] && across > 0.6) {
        flag = FLAG_EYE;
        shade = 0;
      } else if (shape === orca && orcaPatch(s, across)) {
        flag = FLAG_WHITE;
      } else if (s > shape.gills[0] && s < shape.gills[1] && across > 0.58) {
        // Five gill slits.
        if (Math.floor(((s - shape.gills[0]) / (shape.gills[1] - shape.gills[0])) * 5) % 2 === 0) shade *= 0.45;
      } else if (s < 0.05) {
        // Pale snout tip.
        shade = Math.max(shade, 0.7);
      } else if (shape === SHAPES.zebra && s > 0.08 && s < 0.55 && (across < 0.1 || Math.abs(across - 0.6) < 0.08)) {
        // Zebra sharks carry pale ridges down the back.
        shade = Math.max(shade, 0.8);
      } else if (this.marked(s, a * bestSign, effL, across)) {
        flag = FLAG_MARK;
      }
      this.hitFlag = flag;
      this.hitShade = shade;
      return true;
    }

    const tip = bestSign > 0 ? this.finTipRight : this.finTipLeft;
    const [p0, p1, p2] = shape.pectoral;
    if (
      (shape === humpback ? humpbackFlipper(s, a, tip) : shape === orca ? orcaFlipper(s, a, tip) : inTriangle(u, a, effL * p0, 0, effL * p1, 0, effL * p2, tip)) &&
      // Falcate (sickle) fins get a concave trailing edge.
      !(shape.falcate && inTriangle(u, a, effL * p1, 0, effL * (p1 + (p2 - p1) * 0.33), tip * 0.55, effL * p2, tip))
    ) {
      this.hitFlag = this.marked(s, a * bestSign, effL, 0) ? FLAG_MARK : FLAG_FIN;
      this.hitShade = 0.38 + 0.22 * (1 - clamp(a / tip, 0, 1));
      return true;
    }
    const [v0, v1, v2, vr] = shape.pelvic;
    if (
      (vr > 0 && inTriangle(u, a, effL * v0, 0, effL * v1, 0, effL * v2, effL * vr)) ||
      // Forked caudal fin.
      ((shape === humpback || shape === orca) ? whaleFlukes(s, a / effL)
        : shape.caudal > 0 && inTriangle(u, a, effL * 0.86, 0, effL * 0.95, 0, effL, effL * shape.caudal))
    ) {
      this.hitFlag = FLAG_FIN;
      this.hitShade = 0.36;
      return true;
    }
    return false;
  }

  /** Whether a body point (s along, v across) falls on a dark marking. */
  private marked(s: number, v: number, L: number, across: number) {
    if (this.shape === SHAPES.tiger) {
      // Wavy vertical bars over the back half, fading out toward the head.
      if (s < 0.2 || s > 0.9 || across > 0.85) return false;
      const wobble = 0.35 * Math.sin((v / L) * 25 + s * 5);
      const bar = Math.sin(s * Math.PI * 2 * 9 + wobble);
      return bar > 0.65 - 0.5 * smoothstep(0.2, 0.42, s) + 0.4 * smoothstep(0.8, 0.9, s);
    }
    if (this.shape === SHAPES.zebra) {
      // Leopard spots on a jittered grid, so they ride along with the skin.
      if (s < 0.07) return false;
      const gu = (s * L) / (L * 0.06);
      const gv = v / (L * 0.045);
      const cu = Math.floor(gu);
      const cv = Math.floor(gv);
      const jx = hash3(cu, cv, this.sharkId) * 0.5 + 0.25;
      const jy = hash3(cu, cv, this.sharkId + 11) * 0.5 + 0.25;
      return (gu - cu - jx) ** 2 + (gv - cv - jy) ** 2 < 0.08;
    }
    return false;
  }

  /**
   * Build a smooth, undulating render spine from the sim spine, then
   * supersample every cell in the shark's bounding box against the shape.
   * Fully covered cells become solid skin; partial cells become edge glyphs.
   */
  private rasterizeSharks(sharks: Shark[], t: number) {
    const { sharkFlag, sharkShade, sharkKey, sharkDepth, sharkKind, sharkShadow, sharkCells, sharkCellStamp, spine, arc, nodeDepthBuf, nodeScaleBuf, shadowCells, shadowStamp, cw, ch, cols, rows } = this;
    // Clear only previous frame's active shark cells when sparse.
    for (let idx = 0; idx < this.sharkCellCount; idx++) {
      const ci = sharkCells[idx];
      sharkFlag[ci] = 0;
      this.sharkGlyph[ci] = 0;
    }
    this.sharkCellCount = 0;
    shadowCells.length = 0;
    const frameStamp = ++this.sharkFrame;
    const sFrame = ++this.shadowFrame;
    const subRadius = Math.sqrt((0.25 * cw) ** 2 + (0.22 * ch) ** 2);
    const flickerTick = Math.floor(t * 6);

    for (const sh of sharks) {
      const L = sh.length;
      const N = SHARK_NODES;
      const n = sh.nodes;
      const swim = clamp(sh.speed / 60, 0.4, 1.4);
      this.shape = SHAPES[sh.kind];
      this.sharkId = sh.id;
      const isWhale = sh.kind === 'whale' || sh.kind === 'orca';
      const kindIndex = KINDS.indexOf(sh.kind);
      const secretCells = this.glyphMode === 'hanzi' && isWhale && sh.id === 1 ? [-1, -1, -1, -1] : null;
      const secretDistances = [Infinity, Infinity, Infinity, Infinity];

      const nDepth = sh.nodeDepth;
      let maxScale = 0;
      for (let k = 0; k < N; k++) {
        const z = nDepth ? nDepth[k] : sh.depth;
        const sc = depthScale(z);
        nodeDepthBuf[k] = z;
        nodeScaleBuf[k] = sc;
        if (sc > maxScale) maxScale = sc;
      }

      // Travelling body wave, scaled by local 3D perspective depth along the spine.
      for (let k = 0; k < N; k++) {
        const s = k / (N - 1);
        const a = Math.max(0, k - 1);
        const b = Math.min(N - 1, k + 1);
        let tx = n[a * 2] - n[b * 2];
        let ty = n[a * 2 + 1] - n[b * 2 + 1];
        const tl = Math.sqrt(tx * tx + ty * ty) || 1;
        tx /= tl;
        ty /= tl;
        const amp = L * nodeScaleBuf[k] * 0.05 * (0.1 + 0.9 * Math.pow(s, 1.8)) * swim * this.bodySwing;
        const off = amp * Math.sin(sh.phase - s * 5.2);
        spine[k * 2] = n[k * 2] - ty * off;
        spine[k * 2 + 1] = n[k * 2 + 1] + tx * off;
      }
      arc[0] = 0;
      for (let k = 1; k < N; k++) {
        const dx = spine[k * 2] - spine[(k - 1) * 2];
        const dy = spine[k * 2 + 1] - spine[(k - 1) * 2 + 1];
        arc[k] = arc[k - 1] + Math.sqrt(dx * dx + dy * dy);
      }
      this.arcTotal = arc[N - 1] || 1;
      this.prepareSpineSegments();

      // Bank into turns: the inside fin foreshortens, the outside one spreads.
      // Perspective-scale pectoral reach by shoulder depth (node 6).
      const bank = clamp(sh.turn * 0.45, -0.35, 0.35);
      const flex = 1 + 0.06 * Math.sin(sh.phase * 0.5);
      const shoulderScale = nodeScaleBuf[6];
      const reachFin = this.shape.pectoral[3];
      this.finTipRight = L * shoulderScale * reachFin * flex * (1 - bank);
      this.finTipLeft = L * shoulderScale * reachFin * flex * (1 + bank);

      const maxL = L * maxScale;
      const reach = Math.max(maxL * 0.36, this.finTipLeft, this.finTipRight);
      const maxBodyW = (this.shape === orca ? 0.165 : 0.14) * maxL;
      const finReach = Math.max(this.finTipLeft, this.finTipRight);
      const flukeReach = 0.24 * L * nodeScaleBuf[N - 2];
      const padCell = Math.max(cw, ch) + subRadius;

      // Build tight per-row column spans from the 19 spine capsules instead of scanning a loose rectangle.
      const { rowMinC, rowMaxC, segMinX, segMaxX, segMinY, segMaxY } = this;
      rowMinC.fill(cols);
      rowMaxC.fill(-1);
      let rMin = rows;
      let rMax = -1;
      for (let k = 0; k < N - 1; k++) {
        const s0 = arc[k] / this.arcTotal;
        const s1 = arc[k + 1] / this.arcTotal;
        const segScale = nodeScaleBuf[k] > nodeScaleBuf[k + 1] ? nodeScaleBuf[k] : nodeScaleBuf[k + 1];
        let rad = isWhale ? (this.shape === orca ? 0.165 : 0.14) * L * segScale : reach;
        if (isWhale) {
          if (s1 >= 0.18 && s0 <= 0.52) rad = Math.max(rad, finReach);
          if (s1 >= 0.80) rad = Math.max(rad, flukeReach);
        }
        rad += padCell;
        const sr0 = Math.max(0, Math.floor((segMinY[k] - rad) / ch));
        const sr1 = Math.min(rows - 1, Math.floor((segMaxY[k] + rad) / ch));
        const sc0 = Math.max(0, Math.floor((segMinX[k] - rad) / cw));
        const sc1 = Math.min(cols - 1, Math.floor((segMaxX[k] + rad) / cw));
        if (sr0 > sr1 || sc0 > sc1) continue;
        if (sr0 < rMin) rMin = sr0;
        if (sr1 > rMax) rMax = sr1;
        for (let r = sr0; r <= sr1; r++) {
          if (sc0 < rowMinC[r]) rowMinC[r] = sc0;
          if (sc1 > rowMaxC[r]) rowMaxC[r] = sc1;
        }
      }
      if (rMin > rMax) continue;

      const skipBeyond = reach + subRadius;
      const skipBeyond2 = skipBeyond * skipBeyond;
      const ds = subRadius / (Math.max(1, maxL));
      const halfCw = cw * 0.5;
      const halfCh = ch * 0.5;
      const s0x = SUBSAMPLES[0] * cw, s0y = SUBSAMPLES[1] * ch;
      const s1x = SUBSAMPLES[2] * cw, s1y = SUBSAMPLES[3] * ch;
      const s2x = SUBSAMPLES[4] * cw, s2y = SUBSAMPLES[5] * ch;
      const s3x = SUBSAMPLES[6] * cw, s3y = SUBSAMPLES[7] * ch;
      const invCw09 = 1 / (cw * 0.9);
      const lastSeg = N - 2;
      const castShadow = this.seascapeEnabled;

      for (let r = rMin; r <= rMax; r++) {
        const c0 = rowMinC[r];
        const c1 = rowMaxC[r];
        if (c0 > c1) continue;
        const y = r * ch;
        const cy = y + halfCh;
        const rowOff = r * cols;
        let hintK = -1;
        for (let c = c0; c <= c1; c++) {
          const x = c * cw;
          const centerHit = this.sampleSharkFast(x + halfCw, cy, L, 0, lastSeg, hintK, skipBeyond2);
          const bestK = this.hitBestK;
          hintK = bestK;
          const dist = this.hitDist;
          if (!centerHit) {
            if (dist > skipBeyond) continue;
            if (isWhale && !whaleSubsampleMayHit(this.shape === orca, this.hitS, dist, this.hitW, maxL, finReach, subRadius, ds)) {
              continue;
            }
          }
          const flag = this.hitFlag;
          const shade = this.hitShade;
          const s = this.hitS;
          const v = this.hitV;
          const w = this.hitW;
          const inBody = this.hitInBody;
          const zLocal = this.hitDepth;

          let hits = centerHit ? 1 : 0;
          if (centerHit && inBody && s > 0.06 && s < 0.88 && dist + 1.35 * subRadius <= w) {
            // Deep interior: all 4 subsamples are guaranteed inside the body.
            hits = 5;
          } else {
            // Subsamples are within a few pixels of center; restrict search to neighbouring spine segments.
            const kLo = bestK > 2 ? bestK - 2 : 0;
            const kHi = bestK + 2 < lastSeg ? bestK + 2 : lastSeg;
            if (this.sampleSharkFast(x + s0x, y + s0y, L, kLo, kHi, bestK, skipBeyond2)) hits++;
            if (this.sampleSharkFast(x + s1x, y + s1y, L, kLo, kHi, bestK, skipBeyond2)) hits++;
            if (!(centerHit && hits >= 3)) {
              if (this.sampleSharkFast(x + s2x, y + s2y, L, kLo, kHi, bestK, skipBeyond2)) hits++;
              if (!(centerHit && hits >= 3)) {
                if (this.sampleSharkFast(x + s3x, y + s3y, L, kLo, kHi, bestK, skipBeyond2)) hits++;
              }
            }
          }
          if (hits === 0) continue;
          const coverage = hits * 0.2;

          const i = rowOff + c;
          // Depth-accurate seabed cast shadow (offset scales with height above ocean floor).
          if (castShadow && centerHit && coverage >= 0.6) {
            const sc = c + Math.round((zLocal * L * 0.12) / cw) + 1;
            const sr = r + Math.round((zLocal * L * 0.15) / ch) + 1;
            if (sc < cols && sr < rows) {
              const si = sr * cols + sc;
              if (shadowStamp[si] !== sFrame) {
                shadowStamp[si] = sFrame;
                shadowCells.push(si);
              }
            }
          }

          // Per-cell 3D Z-buffer: shallower whale segments always occlude deeper ones.
          if (sharkCellStamp[i] === frameStamp && sharkFlag[i] !== 0 && zLocal < sharkDepth[i]) {
            continue;
          }
          if (sharkCellStamp[i] !== frameStamp) {
            sharkCellStamp[i] = frameStamp;
            sharkCells[this.sharkCellCount++] = i;
          }
          // Body-anchored key so each glyph rides along with the skin.
          const key = (hash3(Math.round(s * 52), Math.round(v * invCw09), sh.id) * 4294967295) >>> 0;
          sharkKey[i] = key;
          sharkDepth[i] = zLocal;
          sharkKind[i] = kindIndex;

          if (centerHit && coverage >= 0.6) {
            sharkFlag[i] = flag;
            if (this.glyphMode === 'hanzi' && isWhale) {
              // s and v follow the bent spine, so anatomical labels swim with the body.
              const glyph = flag === FLAG_EYE ? '目'
                : flag === FLAG_FIN ? (s >= .84 ? '尾' : '鳍')
                : flag === FLAG_RIDGE ? '鳍'
                : s < .1 ? '吻'
                : s < .6 && Math.abs(v) < w * .32 ? '背' : '';
              this.sharkGlyph[i] = glyph ? glyph.charCodeAt(0) : 0;
              if (secretCells && !glyph && flag === FLAG_BODY && v > 0 && s >= .28 && s < .64) {
                const slot = Math.min(3, Math.floor((s - .28) / .09));
                const distance = ((s - (.325 + slot * .09)) * L) ** 2 + (v - w * .6) ** 2;
                if (distance < secretDistances[slot]) { secretDistances[slot] = distance; secretCells[slot] = i; }
              }
            } else this.sharkGlyph[i] = 0;
            const flicker = (hash3(c, r, flickerTick) - 0.5) * 0.06;
            sharkShade[i] = clamp(shade + flicker, 0, 1);
            const sc = c + Math.round((L * 0.035) / cw) + 1;
            const sr = r + Math.round((L * 0.02) / ch) + 1;
            if (sc < cols && sr < rows) sharkShadow[sr * cols + sc] = 1;
          } else {
            sharkFlag[i] = FLAG_EDGE;
            this.sharkGlyph[i] = 0;
            sharkShade[i] = coverage;
          }
        }
      }
      // A quiet signature on one whale's flank; only show it when all four cells fit.
      if (secretCells?.every(i => i >= 0)) {
        for (let k = 0; k < 4; k++) this.sharkGlyph[secretCells[k]] = '深度求索'.charCodeAt(k);
      }
    }
  }

  private drawSharks(t: number) {
    const { ctx, cols, cw, ch, sharkFlag, sharkShade, sharkKey, sharkDepth, sharkKind, sharkCells, sharkCellCount } = this;
    const glyphs = GLYPHS[this.glyphMode];
    const maxW = Math.max(1, cw - 1);
    const halfCw = cw * 0.5;
    const halfCh = ch * 0.5 + 1;
    let lastFill = "";
    for (let idx = 0; idx < sharkCellCount; idx++) {
      const i = sharkCells[idx];
      const flag = sharkFlag[i];
      if (!flag) continue;
      const col = i % cols;
      const row = (i / cols) | 0;
      const x = col * cw;
      const y = row * ch;
      const key = sharkKey[i];
      const shade = sharkShade[i];
      const z = clamp(sharkDepth[i], 0, 1);
      // True water-column light attenuation: surface (z=1) stays 1.0, deep dive (z=0.2) dims smoothly into abyssal blue.
      const dim = 0.28 + 0.72 * Math.pow(z, 0.85);
      const [tr, tg, tb] = SHAPES[KINDS[sharkKind[i]]].tint;

      // Colours re-roll on a staggered clock so the hide shimmers.
      const tick = Math.floor(t * 2.4 + (key % 997) / 97);
      const roll = hash3(key, tick, 7);

      if (flag === FLAG_EDGE) {
        // Soft, anti-aliased silhouette: no block, just a light glyph.
        const set = shade >= 0.5 ? glyphs.edgeHeavy : glyphs.edgeLight;
        const g = (70 + shade * 80) * dim;
        const edgeFill = roll < 0.07 ? this.accents[key % this.accents.length] : this.bodyColor(g);
        if (edgeFill !== lastFill) { ctx.fillStyle = edgeFill; lastFill = edgeFill; }
        ctx.fillText(set[(key >>> 8) % set.length], x + halfCw, y + halfCh, maxW);
        continue;
      }

      let level: number;
      let glyph: string;
      if (flag === FLAG_RIDGE) {
        level = 226;
        glyph = glyphs.ridge[(key >>> 8) % glyphs.ridge.length];
      } else if (flag === FLAG_EYE) {
        level = 46 + shade * 160;
        glyph = glyphs.eye;
      } else if (flag === FLAG_MARK) {
        level = 24 + shade * 22;
        glyph = glyphs.mark[(key >>> 8) % glyphs.mark.length];
      } else if (flag === FLAG_FIN) {
        level = 40 + shade * 120;
        glyph = glyphs.fin[(key >>> 8) % glyphs.fin.length];
      } else {
        level = 46 + shade * 160;
        const jitter = ((key >>> 4) % 3) - 1;
        glyph = glyphs.skin[clamp(Math.floor((1 - shade) * (glyphs.skin.length - .01)) + jitter, 0, glyphs.skin.length - 1)];
      }
      level *= dim;
      if (this.seascapeEnabled && z < 0.92 && flag !== FLAG_WHITE && flag !== FLAG_EYE) {
        const caust = this.seascape.sampleCaustic(x + halfCw, y + ch * 0.5);
        if (caust > 0.04) level = Math.min(255, level + caust * (1 - z) * 34);
      }
      if (this.wake > 0 && z < 0.92 && flag !== FLAG_WHITE && flag !== FLAG_EYE) {
        if (this.renderMode === "physics" && this.ripples.active) {
          const rx = (x * this.ripples.invCellPx) | 0;
          const ry = (y * this.ripples.invCellPx) | 0;
          if (rx > 0 && ry > 0 && rx < this.ripples.gw - 1 && ry < this.ripples.gh - 1) {
            const wh = this.ripples.curr[ry * this.ripples.gw + rx];
            if (wh > 0.035) level = Math.min(255, level + wh * (1.02 - z) * 56);
          }
        } else if (this.renderMode === "poetic" && this.poetic.active && this.rippleStamp[i] === this.rippleFrame && this.rippleGlow[i] > 0) {
          level = Math.min(255, level + (this.rippleGlow[i] / 255) * (1.02 - z) * 52);
        }
      }
      if (this.sharkGlyph[i]) glyph = String.fromCharCode(this.sharkGlyph[i]);
      const bgFill = flag === FLAG_WHITE ? '#f5f5f0' : flag === FLAG_EYE && this.eyeColor ? this.eyeColor : this.bodyColor(level);
      if (bgFill !== lastFill) { ctx.fillStyle = bgFill; lastFill = bgFill; }
      ctx.fillRect(x + 1, y + 1, cw - 1, ch - 1);

      let color: string;
      if (flag === FLAG_WHITE) color = '#181818';
      else if (flag === FLAG_EYE && this.eyeColor) color = this.eyeColor === '#000000' ? '#ffffff' : '#181818';
      else if (flag === FLAG_EYE) color = shade > 0.55 ? '#181818' : '#eeeeee';
      else if (flag === FLAG_MARK) color = `rgb(${Math.round(70 * tr)},${Math.round(70 * tg)},${Math.round(70 * tb)})`;
      else if (z < 0.54) color = shade > 0.55 ? this.deepGlyphDark : this.deepGlyphLight;
      else if (roll < 0.09) color = this.accents[key % this.accents.length];
      else if (roll < 0.13) color = "#ffffff";
      else color = shade > 0.55 ? "#181818" : "#eeeeee";
      if (color !== lastFill) { ctx.fillStyle = color; lastFill = color; }
      ctx.fillText(glyph, x + halfCw, y + halfCh, maxW);
    }
  }

  /**
   * Two-pass GPU-friendly whale draw using the packed GlyphSheet atlas:
   * Pass 1 batches all solid background blocks by quantized colour bucket (at most ~30 fillStyle sets).
   * Pass 2 blits all glyphs from a single offscreen texture via drawImage (zero fillText calls).
   */
  private drawSharksAtlas(t: number) {
    const { ctx, cols, cw, ch, dpr, sharkFlag, sharkShade, sharkKey, sharkDepth, sharkKind, sharkCells, sharkCellCount, rectBuckets, rectBucketStyles, glyphQueueCell, glyphQueueChar, glyphQueueColor } = this;
    const sheet = this.sheet!;
    const glyphs = GLYPHS[this.glyphMode];
    for (let b = 0; b < rectBuckets.length; b++) rectBuckets[b].length = 0;
    glyphQueueCell.length = 0;
    glyphQueueChar.length = 0;
    glyphQueueColor.length = 0;

    for (let idx = 0; idx < sharkCellCount; idx++) {
      const i = sharkCells[idx];
      const flag = sharkFlag[i];
      if (!flag) continue;
      const key = sharkKey[i];
      const shade = sharkShade[i];
      const z = clamp(sharkDepth[i], 0, 1);
      const dim = 0.28 + 0.72 * Math.pow(z, 0.85);
      const tick = Math.floor(t * 2.4 + (key % 997) / 97);
      const roll = hash3(key, tick, 7);

      if (flag === FLAG_EDGE) {
        const set = shade >= 0.5 ? glyphs.edgeHeavy : glyphs.edgeLight;
        const g = (70 + shade * 80) * dim;
        // Quantize edge shades to 32 levels so the glyph sheet stays compact.
        const edgeColor = roll < 0.07 ? this.accents[key % this.accents.length] : this.bodyColorLUT[clamp(Math.round(g) & 0xf8, 0, 255)];
        glyphQueueCell.push(i);
        glyphQueueChar.push(set[(key >>> 8) % set.length]);
        glyphQueueColor.push(edgeColor);
        continue;
      }

      let level: number;
      let glyph: string;
      if (flag === FLAG_RIDGE) {
        level = 226;
        glyph = glyphs.ridge[(key >>> 8) % glyphs.ridge.length];
      } else if (flag === FLAG_EYE) {
        level = 46 + shade * 160;
        glyph = glyphs.eye;
      } else if (flag === FLAG_MARK) {
        level = 24 + shade * 22;
        glyph = glyphs.mark[(key >>> 8) % glyphs.mark.length];
      } else if (flag === FLAG_FIN) {
        level = 40 + shade * 120;
        glyph = glyphs.fin[(key >>> 8) % glyphs.fin.length];
      } else {
        level = 46 + shade * 160;
        const jitter = ((key >>> 4) % 3) - 1;
        glyph = glyphs.skin[clamp(Math.floor((1 - shade) * (glyphs.skin.length - .01)) + jitter, 0, glyphs.skin.length - 1)];
      }
      level *= dim;
      if (this.seascapeEnabled && z < 0.92 && flag !== FLAG_WHITE && flag !== FLAG_EYE) {
        const col = i % cols;
        const row = (i / cols) | 0;
        const caust = this.seascape.sampleCaustic((col + 0.5) * cw, (row + 0.5) * ch);
        if (caust > 0.04) level = Math.min(255, level + caust * (1 - z) * 34);
      }
      if (this.wake > 0 && z < 0.92 && flag !== FLAG_WHITE && flag !== FLAG_EYE) {
        if (this.renderMode === "physics" && this.ripples.active) {
          const col = i % cols;
          const row = (i / cols) | 0;
          const rx = ((col * cw) * this.ripples.invCellPx) | 0;
          const ry = ((row * ch) * this.ripples.invCellPx) | 0;
          if (rx > 0 && ry > 0 && rx < this.ripples.gw - 1 && ry < this.ripples.gh - 1) {
            const wh = this.ripples.curr[ry * this.ripples.gw + rx];
            if (wh > 0.035) level = Math.min(255, level + wh * (1.02 - z) * 56);
          }
        } else if (this.renderMode === "poetic" && this.poetic.active && this.rippleStamp[i] === this.rippleFrame && this.rippleGlow[i] > 0) {
          level = Math.min(255, level + (this.rippleGlow[i] / 255) * (1.02 - z) * 52);
        }
      }
      if (this.sharkGlyph[i]) glyph = String.fromCharCode(this.sharkGlyph[i]);

      let bgBucket: number;
      if (flag === FLAG_WHITE) bgBucket = 64;
      else if (flag === FLAG_EYE && this.eyeColor) bgBucket = this.eyeColor === '#000000' ? 65 : 66;
      else bgBucket = clamp(Math.round(level) >> 2, 0, 63);
      rectBuckets[bgBucket].push(i);

      let color: string;
      if (flag === FLAG_WHITE) color = '#181818';
      else if (flag === FLAG_EYE && this.eyeColor) color = this.eyeColor === '#000000' ? '#ffffff' : '#181818';
      else if (flag === FLAG_EYE) color = shade > 0.55 ? '#181818' : '#eeeeee';
      else if (flag === FLAG_MARK) {
        const [tr, tg, tb] = SHAPES[KINDS[sharkKind[i]]].tint;
        color = `rgb(${Math.round(70 * tr)},${Math.round(70 * tg)},${Math.round(70 * tb)})`;
      } else if (z < 0.54) color = shade > 0.55 ? this.deepGlyphDark : this.deepGlyphLight;
      else if (roll < 0.09) color = this.accents[key % this.accents.length];
      else if (roll < 0.13) color = "#ffffff";
      else color = shade > 0.55 ? "#181818" : "#eeeeee";

      glyphQueueCell.push(i);
      glyphQueueChar.push(glyph);
      glyphQueueColor.push(color);
    }

    // Pass 1: batched background rectangles in device pixels.
    const rectW = Math.max(1, Math.round((cw - 1) * dpr));
    const rectH = Math.max(1, Math.round((ch - 1) * dpr));
    const off = Math.round(dpr);
    for (let b = 0; b < rectBuckets.length; b++) {
      const bucket = rectBuckets[b];
      if (bucket.length === 0) continue;
      ctx.fillStyle = rectBucketStyles[b];
      for (let k = 0; k < bucket.length; k++) {
        const i = bucket[k];
        const dx = Math.round((i % cols) * cw * dpr) + off;
        const dy = Math.round(((i / cols) | 0) * ch * dpr) + off;
        ctx.fillRect(dx, dy, rectW, rectH);
      }
    }

    // Pass 2: single-texture glyph blits in device pixels.
    for (let k = 0; k < glyphQueueCell.length; k++) {
      const i = glyphQueueCell[k];
      const dx = Math.round((i % cols) * cw * dpr);
      const dy = Math.round(((i / cols) | 0) * ch * dpr);
      sheet.draw(ctx, glyphQueueChar[k], glyphQueueColor[k], dx, dy);
    }
  }

  // ── fish, dots, heat ────────────────────────────────────────────────

  /**
   * Snap each fish to a cell and bucket it by brightness: far fish are dim,
   * near fish brighter, and turning or panicking fish glint. Nearer fish
   * claim a cell first when two land in the same one.
   */
  private markFish(world: World) {
    const { fishStamp, fishBuckets, sharkFlag } = this;
    const frame = ++this.frameId;
    for (const bucket of fishBuckets) bucket.length = 0;
    for (let pass = 0; pass < 2; pass++) {
      for (const f of world.fish) {
        if (!f.alive || (f.depth > 0.78 ? 0 : 1) !== pass) continue;
        const i = this.cellIndex(f.x, f.y);
        if (i < 0 || fishStamp[i] === frame || sharkFlag[i]) continue;
        fishStamp[i] = frame;
        const glint = clamp(Math.abs(f.turn) / 3.5, 0, 1);
        const v = 0.3 + (0.4 * (f.depth - 0.55)) / 0.45 + 0.3 * Math.max(glint, f.alarm);
        fishBuckets[clamp(Math.floor(v * FISH_ALPHAS.length), 0, FISH_ALPHAS.length - 1)].push(i);
      }
    }
  }

  private drawFish() {
    const { ctx, cw, ch, cols, fishBuckets } = this;
    const glyphs = GLYPHS[this.glyphMode].fish;
    const maxW = Math.max(1, cw - 1);
    const halfCw = cw * 0.5;
    const halfCh = ch * 0.5 + 1;
    for (let b = 0; b < fishBuckets.length; b++) {
      const bucket = fishBuckets[b];
      if (!bucket.length) continue;
      ctx.fillStyle = this.fishStyles[b];
      for (const i of bucket) {
        ctx.fillText(glyphs[i % glyphs.length], (i % cols) * cw + halfCw, ((i / cols) | 0) * ch + halfCh, maxW);
      }
    }
  }

  private drawFishAtlas() {
    const { ctx, cw, ch, dpr, cols, fishBuckets } = this;
    const sheet = this.sheet!;
    const glyphs = GLYPHS[this.glyphMode].fish;
    for (let b = 0; b < fishBuckets.length; b++) {
      const bucket = fishBuckets[b];
      if (!bucket.length) continue;
      const color = this.fishStyles[b];
      for (let k = 0; k < bucket.length; k++) {
        const i = bucket[k];
        sheet.draw(ctx, glyphs[i % glyphs.length], color, Math.round((i % cols) * cw * dpr), Math.round(((i / cols) | 0) * ch * dpr));
      }
    }
  }

  private drawHeat() {
    const { ctx, heat, cols, cw, ch } = this;
    const maxW = Math.max(1, cw - 1);
    for (let i = 0; i < heat.length; i++) {
      const h = heat[i];
      if (h < 0.08) continue;
      const col = i % cols;
      const row = (i / cols) | 0;
      ctx.fillStyle = `rgba(${this.rgb.join(',')},${Math.min(1, h * 1.6).toFixed(2)})`;
      ctx.fillText(h > 0.6 ? "*" : "·", col * cw + cw / 2, row * ch + ch / 2 + 1, maxW);
    }
  }

  private drawHeatAtlas() {
    const { ctx, heat, cols, cw, ch, dpr } = this;
    const sheet = this.sheet!;
    for (let i = 0; i < heat.length; i++) {
      const h = heat[i];
      if (h < 0.08) continue;
      const col = i % cols;
      const row = (i / cols) | 0;
      const alpha = (Math.round(Math.min(1, h * 1.6) * 5) / 5).toFixed(1);
      const color = `rgba(${this.rgb[0]},${this.rgb[1]},${this.rgb[2]},${alpha})`;
      sheet.draw(ctx, h > 0.6 ? "*" : "·", color, Math.round(col * cw * dpr), Math.round(row * ch * dpr));
    }
  }

  /**
   * Sparse wake rendering: only iterates cells flagged during diffuse() whose
   * wake intensity exceeds the visibility threshold, avoiding full-grid scans
   * and per-frame TypedArray allocations.
   */
  private drawDots() {
    const { ctx, cols, cw, ch, energy, sharkFlag, fishStamp, frameId, wakeCells, wakeBuckets, wakeStyles, wake } = this;
    for (let b = 0; b < ALPHA_LEVELS; b++) wakeBuckets[b].length = 0;
    for (let k = 0; k < wakeCells.length; k++) {
      const i = wakeCells[k];
      if (sharkFlag[i] || fishStamp[i] === frameId) continue;
      const e = energy[i] * wake;
      if (e <= 0.45) continue;
      const level = clamp(Math.floor((e - 0.45) * 5), 0, ALPHA_LEVELS - 1);
      wakeBuckets[level].push(i);
    }
    const size = Math.max(2, Math.round(cw * 0.19)) + 1;
    const xOff = cw * 0.66 - size / 2;
    const yOff = ch * 0.64 - size / 2;
    for (let b = 0; b < ALPHA_LEVELS; b++) {
      const bucket = wakeBuckets[b];
      if (bucket.length === 0) continue;
      ctx.fillStyle = wakeStyles[b];
      for (let k = 0; k < bucket.length; k++) {
        const i = bucket[k];
        const col = i % cols;
        const row = (i / cols) | 0;
        ctx.fillRect(Math.round(col * cw + xOff), Math.round(row * ch + yOff), size, size);
      }
    }
  }

  /** Choose a poetic arc glyph for concentric rings using only bundled font subsets. */
  private pickPoeticRingGlyph(amp: number, cosA: number, sinA: number, radius: number, seedIdx: number) {
    if (this.glyphMode === "hanzi") {
      if (amp < 0.17) return (seedIdx & 1) ? "丶" : "·";
      if (amp > 0.44 && (seedIdx % 9) === 0) {
        return POETIC_HANZI_ACCENTS[seedIdx % POETIC_HANZI_ACCENTS.length];
      }
      const ax = cosA < 0 ? -cosA : cosA;
      const ay = sinA < 0 ? -sinA : sinA;
      if (ay > ax * 2.05) return amp > 0.34 ? "〜" : "一";
      if (ax > ay * 2.05) return "丨";
      return cosA * sinA > 0 ? "丿" : "丶";
    }
    if (amp < 0.16) return (seedIdx & 1) ? "·" : ".";
    const ax = cosA < 0 ? -cosA : cosA;
    const ay = sinA < 0 ? -sinA : sinA;
    if (amp < 0.23) return (seedIdx % 3 === 0) ? "'" : (ax > ay ? ":" : "·");
    if (ax > ay * 2.0) {
      if (radius < 115) return cosA < 0 ? "(" : ")";
      return amp > 0.34 ? "|" : ":";
    }
    if (ay > ax * 2.0) return amp > 0.34 ? "~" : "-";
    return cosA * sinA > 0 ? "/" : "\\";
  }

  /**
   * Project poetic concentric echo rings and drifting glints onto display cells
   * in O(ring perimeter + mote count) with zero per-frame allocations.
   */
  private collectPoeticRipples() {
    const {
      poetic, cols, rows, cw, ch, sharkFlag, sharkDepth, fishStamp, frameId,
      rippleStamp, rippleGlow, rippleStyles, rippleOverStyles,
      rippleWaterCell, rippleWaterChar, rippleWaterStyle,
      rippleOverCell, rippleOverChar, rippleOverStyle,
    } = this;
    rippleWaterCell.length = 0;
    rippleWaterChar.length = 0;
    rippleWaterStyle.length = 0;
    rippleOverCell.length = 0;
    rippleOverChar.length = 0;
    rippleOverStyle.length = 0;

    const rFrame = ++this.rippleFrame;
    const invCw = 1 / cw;
    const invCh = 1 / ch;
    const cellStep = Math.min(cw, ch) * 0.95;
    const wakeScale = Math.min(2.2, Math.sqrt(this.wake));

    const rings = poetic.rings;
    for (let rIdx = 0; rIdx < rings.length; rIdx++) {
      const ring = rings[rIdx];
      if (!ring.active || ring.env < 0.05) continue;
      const radius = ring.radius;
      const steps = clamp(Math.round((TAU * radius) / cellStep), 18, 128);
      const seedBase = (ring.seed * 31) | 0;
      for (let k = 0; k < steps; k++) {
        const ang = (k / steps) * TAU;
        // Gentle calligraphic brush-pressure variation so rings breathe rather than look mechanical.
        const breath = 0.70 + 0.30 * Math.sin(ang * 3 + ring.seed) * Math.cos(ang * 2 - ring.seed * 0.7);
        const amp = ring.env * breath * wakeScale;
        if (amp < 0.085) continue;
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);
        const c = Math.floor((ring.x + cosA * radius) * invCw);
        const r = Math.floor((ring.y + sinA * radius) * invCh);
        if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
        const i = r * cols + c;
        if (rippleStamp[i] === rFrame) continue;
        rippleStamp[i] = rFrame;
        rippleGlow[i] = 0;

        const level = clamp(Math.floor((amp - 0.07) * 7.8), 0, RIPPLE_ALPHAS.length - 1);
        const chGlyph = this.pickPoeticRingGlyph(amp, cosA, sinA, radius, seedBase + k);
        const sf = sharkFlag[i];
        if (sf === 0) {
          if (fishStamp[i] === frameId) continue;
          rippleWaterCell.push(i);
          rippleWaterChar.push(chGlyph);
          rippleWaterStyle.push(rippleStyles[level]);
        } else {
          if (sharkDepth[i] < 0.92) {
            rippleGlow[i] = Math.min(255, Math.round(amp * 180));
          }
          if (sharkDepth[i] < 0.78 && amp > 0.22) {
            rippleOverCell.push(i);
            rippleOverChar.push(chGlyph);
            rippleOverStyle.push(rippleOverStyles[level]);
          }
        }
      }
    }

    const motes = poetic.motes;
    const hanzi = this.glyphMode === "hanzi";
    for (let mIdx = 0; mIdx < motes.length; mIdx++) {
      const m = motes[mIdx];
      if (!m.active) continue;
      const u = m.age / m.life;
      const fadeIn = u < 0.2 ? u / 0.2 : 1;
      const twinkle = 0.52 + 0.48 * Math.sin(m.age * 4.4 + m.phase);
      const amp = fadeIn * Math.pow(1 - u, 1.15) * twinkle * wakeScale;
      if (amp < 0.09) continue;
      const c = Math.floor(m.x * invCw);
      const r = Math.floor(m.y * invCh);
      if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
      const i = r * cols + c;
      if (rippleStamp[i] === rFrame || sharkFlag[i] !== 0 || fishStamp[i] === frameId) continue;
      rippleStamp[i] = rFrame;
      rippleGlow[i] = 0;

      const level = clamp(Math.floor((amp - 0.07) * 7.5), 0, RIPPLE_ALPHAS.length - 1);
      const glyph = hanzi
        ? (m.bright && amp > 0.48 ? "丶" : amp > 0.26 ? "·" : "、")
        : (m.bright && amp > 0.52 ? "*" : amp > 0.34 ? "+" : amp > 0.20 ? "·" : ".");
      rippleWaterCell.push(i);
      rippleWaterChar.push(glyph);
      rippleWaterStyle.push(rippleStyles[level]);
    }
  }

  /** Choose a wavefront-aligned glyph (ASCII tangent strokes or Hanzi water glyphs). */
  private pickRippleGlyph(amp: number, gx: number, gy: number) {
    if (this.glyphMode === "hanzi") {
      const idx = clamp(Math.floor((amp - 0.095) * 11), 0, HANZI_RIPPLES.length - 1);
      return HANZI_RIPPLES[idx];
    }
    if (amp < 0.125) return "·";
    const ax = gx < 0 ? -gx : gx;
    const ay = gy < 0 ? -gy : gy;
    if (ax + ay < 0.04) return amp > 0.34 ? "=" : "~";
    if (ax > ay * 2.15) return amp > 0.24 ? "|" : ":";
    if (ay > ax * 2.15) return amp > 0.34 ? "=" : amp > 0.20 ? "~" : "-";
    // In screen coordinates (y downward), radial gradient has gx*gy > 0 on top-left/bottom-right arcs -> tangent '/'.
    return gx * gy > 0 ? "/" : "\\";
  }

  /**
   * Project sparse active physical wave cells onto display character cells
   * without scanning the full screen. Splits open-water ripples from shallow
   * crest overlays that glide over submerged whales.
   */
  private collectRipples() {
    const {
      ripples, cols, rows, cw, ch, sharkFlag, sharkDepth, fishStamp, frameId,
      rippleStamp, rippleStyles, rippleOverStyles,
      rippleWaterCell, rippleWaterChar, rippleWaterStyle,
      rippleOverCell, rippleOverChar, rippleOverStyle,
    } = this;
    rippleWaterCell.length = 0;
    rippleWaterChar.length = 0;
    rippleWaterStyle.length = 0;
    rippleOverCell.length = 0;
    rippleOverChar.length = 0;
    rippleOverStyle.length = 0;

    const vCount = ripples.visibleCount;
    if (vCount === 0) return;

    const rFrame = ++this.rippleFrame;
    const gw = ripples.gw;
    const cellPx = ripples.cellPx;
    const invCw = 1 / cw;
    const invCh = 1 / ch;
    const halfCw = cw * 0.5;
    const halfCh = ch * 0.5;
    const wakeScale = Math.min(2.2, Math.sqrt(this.wake));
    const visible = ripples.visibleCells;

    for (let k = 0; k < vCount; k++) {
      const pi = visible[k];
      const gx = pi % gw;
      const gy = (pi / gw) | 0;
      const c0 = Math.max(0, Math.floor((gx * cellPx) * invCw));
      const c1 = Math.min(cols - 1, Math.floor(((gx + 1) * cellPx) * invCw));
      const r0 = Math.max(0, Math.floor((gy * cellPx) * invCh));
      const r1 = Math.min(rows - 1, Math.floor(((gy + 1) * cellPx) * invCh));
      for (let r = r0; r <= r1; r++) {
        const rowOff = r * cols;
        const py = r * ch + halfCh;
        for (let c = c0; c <= c1; c++) {
          const i = rowOff + c;
          if (rippleStamp[i] === rFrame) continue;
          rippleStamp[i] = rFrame;
          const h = ripples.sample(c * cw + halfCw, py);
          const amp = (h < 0 ? -h : h) * wakeScale;
          if (amp < 0.095) continue;
          const level = clamp(Math.floor((amp - 0.095) * 9.5), 0, RIPPLE_ALPHAS.length - 1);
          const chGlyph = this.pickRippleGlyph(amp, ripples.sGx, ripples.sGy);
          const sf = sharkFlag[i];
          if (sf === 0) {
            if (fishStamp[i] === frameId) continue;
            rippleWaterCell.push(i);
            rippleWaterChar.push(chGlyph);
            rippleWaterStyle.push(rippleStyles[level]);
          } else if (sharkDepth[i] < 0.78 && h > 0.13 && amp > 0.16) {
            rippleOverCell.push(i);
            rippleOverChar.push(chGlyph);
            rippleOverStyle.push(rippleOverStyles[level]);
          }
        }
      }
    }
  }

  private drawRipplesAtlas(cells: number[], chars: string[], styles: string[]) {
    const { ctx, cols, cw, ch, dpr } = this;
    const sheet = this.sheet!;
    for (let k = 0; k < cells.length; k++) {
      const i = cells[k];
      sheet.draw(ctx, chars[k], styles[k], Math.round((i % cols) * cw * dpr), Math.round(((i / cols) | 0) * ch * dpr));
    }
  }

  private drawRipples(cells: number[], chars: string[], styles: string[]) {
    const { ctx, cols, cw, ch } = this;
    const maxW = Math.max(1, cw - 1);
    const halfCw = cw * 0.5;
    const halfCh = ch * 0.5 + 1;
    let lastFill = "";
    for (let k = 0; k < cells.length; k++) {
      const i = cells[k];
      const style = styles[k];
      if (style !== lastFill) {
        ctx.fillStyle = style;
        lastFill = style;
      }
      ctx.fillText(chars[k], (i % cols) * cw + halfCw, ((i / cols) | 0) * ch + halfCh, maxW);
    }
  }

  // ── ambient wind swells, perspective seabed & cast shadows ──────────

  private pickSwellGlyph(amp: number, kind: number) {
    const poetic = this.renderMode === "poetic";
    if (this.glyphMode === "hanzi") {
      if (poetic) {
        if (amp > 0.62) return "〜";
        return amp > 0.30 ? "一" : "丶";
      }
      if (kind === 3) return "浪";
      if (amp > 0.62) return "潮";
      if (amp > 0.34) return "〜";
      return "一";
    }
    if (poetic) {
      if (amp > 0.68) return "~";
      return amp > 0.32 ? "-" : "·";
    }
    if (kind === 3) return amp > 0.84 ? "*" : "=";
    if (amp < 0.24) return "-";
    if (kind === 0) return amp > 0.54 ? "=" : "~";
    if (kind === 1) return amp > 0.52 ? "/" : "~";
    return amp > 0.52 ? "\\" : "~";
  }

  private collectSwells() {
    const {
      seascape, sharkFlag, sharkDepth, fishStamp, frameId,
      swellStyles, swellOverStyles,
      swellWaterCell, swellWaterChar, swellWaterStyle,
      swellOverCell, swellOverChar, swellOverStyle,
    } = this;
    swellWaterCell.length = 0;
    swellWaterChar.length = 0;
    swellWaterStyle.length = 0;
    swellOverCell.length = 0;
    swellOverChar.length = 0;
    swellOverStyle.length = 0;

    const count = seascape.swellCount;
    const cells = seascape.swellCells;
    const amps = seascape.swellAmp;
    const kinds = seascape.swellKind;
    const maxLevel = swellStyles.length - 1;

    for (let k = 0; k < count; k++) {
      const i = cells[k];
      const amp = amps[k];
      const kind = kinds[k];
      const level = clamp(Math.floor(amp * swellStyles.length), 0, maxLevel);
      const glyph = this.pickSwellGlyph(amp, kind);
      const sf = sharkFlag[i];
      if (sf === 0) {
        if (fishStamp[i] === frameId) continue;
        swellWaterCell.push(i);
        swellWaterChar.push(glyph);
        swellWaterStyle.push(swellStyles[level]);
      } else if (sharkDepth[i] < 0.72 && amp > 0.38) {
        // Surface wind swells visibly pass *over* deeply diving whales for 3D depth separation.
        swellOverCell.push(i);
        swellOverChar.push(glyph);
        swellOverStyle.push(swellOverStyles[level]);
      }
    }
  }

  private pickReefCell(kind: number, elev: number, phase: number, seed: number, caustic: number, t: number): { glyph: string; style: string } {
    const hanzi = this.glyphMode === "hanzi";
    const lift = caustic * (0.45 + 0.55 * elev);
    if (kind === REEF_CORAL) {
      const set = hanzi ? REEF_CORAL_HANZI : REEF_CORAL_ASCII;
      const lvl = clamp(Math.floor((elev - 0.50) * 5.2 + lift * 2.2), 0, this.reefCoralStyles.length - 1);
      return { glyph: set[seed % set.length], style: this.reefCoralStyles[lvl] };
    }
    if (kind === REEF_KELP) {
      const set = hanzi ? REEF_KELP_HANZI : REEF_KELP_ASCII;
      const sway = Math.sin(t * 1.15 + phase);
      const gIdx = clamp(Math.floor((sway * 0.5 + 0.5) * set.length), 0, set.length - 1);
      const lvl = clamp(Math.floor(elev * 2.4 + lift * 1.8), 0, this.reefKelpStyles.length - 1);
      return { glyph: set[gIdx], style: this.reefKelpStyles[lvl] };
    }
    if (kind === REEF_ROCK) {
      const set = hanzi ? REEF_ROCK_HANZI : REEF_ROCK_ASCII;
      const lvl = clamp(Math.floor((elev - 0.25) * 4.5 + lift * 2.0), 0, this.reefRockStyles.length - 1);
      return { glyph: set[seed % set.length], style: this.reefRockStyles[lvl] };
    }
    const set = hanzi ? REEF_SAND_HANZI : REEF_SAND_ASCII;
    const lvl = clamp(Math.floor(lift * 2.4), 0, this.reefSandStyles.length - 1);
    return { glyph: set[seed % set.length], style: this.reefSandStyles[lvl] };
  }

  private drawSeabedAtlas(t: number) {
    const { ctx, cols, cw, ch, dpr, seascape, sharkFlag, fishStamp, frameId } = this;
    const sheet = this.sheet!;
    const count = seascape.reefCount;
    const cells = seascape.reefCells;
    const kinds = seascape.reefKind;
    const elevs = seascape.reefElev;
    const phases = seascape.reefPhase;
    const seeds = seascape.reefSeed;
    const xs = seascape.reefX;
    const ys = seascape.reefY;

    for (let k = 0; k < count; k++) {
      const i = cells[k];
      // Skip cells covered by opaque whale skin or fish; keep under translucent whale edges.
      if ((sharkFlag[i] !== 0 && sharkFlag[i] !== FLAG_EDGE) || fishStamp[i] === frameId) continue;
      const caust = seascape.sampleCaustic(xs[k], ys[k]);
      const { glyph, style } = this.pickReefCell(kinds[k], elevs[k], phases[k], seeds[k], caust, t);
      sheet.draw(ctx, glyph, style, Math.round((i % cols) * cw * dpr), Math.round(((i / cols) | 0) * ch * dpr));
    }
  }

  private drawSeabed(t: number) {
    const { ctx, cols, cw, ch, seascape, sharkFlag, fishStamp, frameId } = this;
    const maxW = Math.max(1, cw - 1);
    const halfCw = cw * 0.5;
    const halfCh = ch * 0.5 + 1;
    const count = seascape.reefCount;
    const cells = seascape.reefCells;
    const kinds = seascape.reefKind;
    const elevs = seascape.reefElev;
    const phases = seascape.reefPhase;
    const seeds = seascape.reefSeed;
    const xs = seascape.reefX;
    const ys = seascape.reefY;
    let lastFill = "";

    for (let k = 0; k < count; k++) {
      const i = cells[k];
      if ((sharkFlag[i] !== 0 && sharkFlag[i] !== FLAG_EDGE) || fishStamp[i] === frameId) continue;
      const caust = seascape.sampleCaustic(xs[k], ys[k]);
      const { glyph, style } = this.pickReefCell(kinds[k], elevs[k], phases[k], seeds[k], caust, t);
      if (style !== lastFill) {
        ctx.fillStyle = style;
        lastFill = style;
      }
      ctx.fillText(glyph, (i % cols) * cw + halfCw, ((i / cols) | 0) * ch + halfCh, maxW);
    }
  }

  private drawShadowsAtlas() {
    const { ctx, cols, cw, ch, dpr, shadowCells, sharkFlag } = this;
    const rectW = Math.max(1, Math.round((cw - 1) * dpr));
    const rectH = Math.max(1, Math.round((ch - 1) * dpr));
    const off = Math.round(dpr);
    ctx.fillStyle = this.shadowStyle;
    for (let k = 0; k < shadowCells.length; k++) {
      const i = shadowCells[k];
      if (sharkFlag[i] !== 0 && sharkFlag[i] !== FLAG_EDGE) continue;
      const dx = Math.round((i % cols) * cw * dpr) + off;
      const dy = Math.round(((i / cols) | 0) * ch * dpr) + off;
      ctx.fillRect(dx, dy, rectW, rectH);
    }
  }

  private drawShadows() {
    const { ctx, cols, cw, ch, shadowCells, sharkFlag } = this;
    ctx.fillStyle = this.shadowStyle;
    for (let k = 0; k < shadowCells.length; k++) {
      const i = shadowCells[k];
      if (sharkFlag[i] !== 0 && sharkFlag[i] !== FLAG_EDGE) continue;
      const col = i % cols;
      const row = (i / cols) | 0;
      ctx.fillRect(col * cw + 1, row * ch + 1, cw - 1, ch - 1);
    }
  }
}
