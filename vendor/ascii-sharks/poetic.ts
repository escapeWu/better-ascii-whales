/**
 * Non-physical, poetic ripple & drifting-glint field for top-down ocean rendering.
 *
 * Instead of solving a 2D PDE grid, this module expresses water disturbances
 * through ease-out concentric echo rings (like rain on a quiet pond or ink
 * diffusing on rice paper) paired with a sparse pool of twinkling water glints.
 *
 * Performance characteristics:
 * - Fixed-capacity preallocated ring (16) and mote (36) pools: zero per-frame allocations.
 * - O(active rings + active motes) step time (~0.01 ms); O(perimeter) projection.
 * - Automatically sleeps at 0 cost when no rings or motes are alive.
 */
import { clamp, TAU } from "./math";

export type RenderMode = "physics" | "poetic";

export const RING_KIND_STONE = 0;
export const RING_KIND_SKIM = 1;
export const RING_KIND_DIVE = 2;

export interface PoeticRing {
  active: boolean;
  x: number;
  y: number;
  /** Elapsed age in seconds; negative values delay an inner echo ring cleanly. */
  age: number;
  duration: number;
  startR: number;
  maxR: number;
  strength: number;
  seed: number;
  kind: number;
  /** Precomputed radius & visibility envelope from the last step() (zero allocation in render). */
  radius: number;
  env: number;
}

export interface PoeticMote {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
  phase: number;
  bright: boolean;
}

const MAX_RINGS = 16;
const MAX_MOTES = 36;
const MIN_SKIM_SPACING = 44;

export class PoeticField {
  width = 0;
  height = 0;
  active = false;
  activeRingCount = 0;
  activeMoteCount = 0;

  readonly rings: PoeticRing[] = Array.from({ length: MAX_RINGS }, () => ({
    active: false,
    x: 0,
    y: 0,
    age: 0,
    duration: 2.2,
    startR: 10,
    maxR: 120,
    strength: 0,
    seed: 0,
    kind: RING_KIND_STONE,
    radius: 0,
    env: 0,
  }));

  readonly motes: PoeticMote[] = Array.from({ length: MAX_MOTES }, () => ({
    active: false,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    age: 0,
    life: 1.8,
    phase: 0,
    bright: false,
  }));

  private ringCursor = 0;
  private moteCursor = 0;
  private lastSkimX = -1e6;
  private lastSkimY = -1e6;
  private seedCounter = 1;

  resize(width: number, height: number) {
    this.width = width;
    this.height = height;
    if (width < 1 || height < 1) this.clear();
  }

  clear() {
    for (let i = 0; i < MAX_RINGS; i++) this.rings[i].active = false;
    for (let i = 0; i < MAX_MOTES; i++) this.motes[i].active = false;
    this.active = false;
    this.activeRingCount = 0;
    this.activeMoteCount = 0;
    this.lastSkimX = -1e6;
    this.lastSkimY = -1e6;
  }

  private nextSeed(): number {
    this.seedCounter = (this.seedCounter * 1664525 + 1013904223) >>> 0;
    return (this.seedCounter / 4294967296) * TAU;
  }

  private spawnRing(
    x: number,
    y: number,
    startR: number,
    maxR: number,
    duration: number,
    strength: number,
    delay: number,
    kind: number,
  ) {
    if (this.width < 1 || this.height < 1 || strength <= 0.02) return;
    // Prefer an inactive slot; otherwise recycle the oldest active slot.
    let slot = -1;
    let oldestProgress = -1;
    let oldestIdx = this.ringCursor;
    for (let i = 0; i < MAX_RINGS; i++) {
      const idx = (this.ringCursor + i) % MAX_RINGS;
      const r = this.rings[idx];
      if (!r.active) {
        slot = idx;
        break;
      }
      const prog = r.age / (r.duration || 1);
      if (prog > oldestProgress) {
        oldestProgress = prog;
        oldestIdx = idx;
      }
    }
    if (slot < 0) slot = oldestIdx;
    this.ringCursor = (slot + 1) % MAX_RINGS;

    const ring = this.rings[slot];
    ring.active = true;
    ring.x = x;
    ring.y = y;
    ring.age = -delay;
    ring.duration = duration;
    ring.startR = startR;
    ring.maxR = maxR;
    ring.strength = clamp(strength, 0.05, 1.25);
    ring.seed = this.nextSeed();
    ring.kind = kind;
    ring.radius = startR;
    ring.env = delay <= 0 ? ring.strength * 0.25 : 0;
    this.active = true;
  }

  private spawnMote(x: number, y: number, vx: number, vy: number, life: number, bright: boolean) {
    if (this.width < 1 || this.height < 1) return;
    let slot = -1;
    for (let i = 0; i < MAX_MOTES; i++) {
      const idx = (this.moteCursor + i) % MAX_MOTES;
      if (!this.motes[idx].active) {
        slot = idx;
        break;
      }
    }
    if (slot < 0) slot = this.moteCursor;
    this.moteCursor = (slot + 1) % MAX_MOTES;

    const m = this.motes[slot];
    m.active = true;
    m.x = x;
    m.y = y;
    m.vx = vx;
    m.vy = vy;
    m.age = 0;
    m.life = life;
    m.phase = this.nextSeed();
    m.bright = bright;
    this.active = true;
  }

  /**
   * Open-water stone drop: three-echo concentric ripples with ease-out decay
   * plus a quiet burst of slowly drifting glints.
   */
  stone(x: number, y: number, strength = 1.0) {
    const s = clamp(strength, 0.45, 1.25);
    this.spawnRing(x, y, 10, 210 * (0.85 + 0.15 * s), 3.4, 1.08 * s, 0, RING_KIND_STONE);
    this.spawnRing(x, y, 8, 148 * (0.85 + 0.15 * s), 2.8, 0.84 * s, 0.26, RING_KIND_STONE);
    this.spawnRing(x, y, 6, 92 * (0.85 + 0.15 * s), 2.2, 0.62 * s, 0.54, RING_KIND_STONE);

    const count = 6;
    const baseAngle = this.nextSeed();
    for (let i = 0; i < count; i++) {
      const a = baseAngle + (i / count) * TAU + (this.nextSeed() - Math.PI) * 0.16;
      const spd = 14 + (i % 3) * 7;
      this.spawnMote(
        x + Math.cos(a) * 16,
        y + Math.sin(a) * 16,
        Math.cos(a) * spd,
        Math.sin(a) * spd,
        2.1 + (i % 3) * 0.45,
        i % 2 === 0,
      );
    }
  }

  /**
   * Tapping a whale's back: a serene moonlit halo expanding as the whale slips
   * deeper, accompanied by rising surface glints.
   */
  diveHalo(x: number, y: number, strength = 0.85) {
    const s = clamp(strength, 0.3, 1.1);
    this.spawnRing(x, y, 14, 150, 2.75, 0.82 * s, 0, RING_KIND_DIVE);
    this.spawnRing(x, y, 10, 96, 2.1, 0.52 * s, 0.28, RING_KIND_DIVE);

    const baseAngle = this.nextSeed();
    for (let i = 0; i < 3; i++) {
      const a = baseAngle + (i / 3) * TAU;
      this.spawnMote(
        x + Math.cos(a) * 16,
        y + Math.sin(a) * 16,
        Math.cos(a) * 10,
        Math.sin(a) * 10,
        2.0 + i * 0.3,
        i === 0,
      );
    }
  }

  /**
   * Finger skim or drag across calm water: spaced stepping-stone rings and
   * delicate trailing glints rather than turbulent wakes.
   */
  skim(x0: number, y0: number, x1: number, y1: number, strength = 0.55) {
    const distFromLast = Math.hypot(x1 - this.lastSkimX, y1 - this.lastSkimY);
    if (distFromLast < MIN_SKIM_SPACING) return;
    this.lastSkimX = x1;
    this.lastSkimY = y1;

    const s = clamp(strength, 0.22, 0.9);
    this.spawnRing(x1, y1, 8, 74 + s * 46, 1.85 + s * 0.55, 0.56 * s, 0, RING_KIND_SKIM);
    if (s > 0.55) {
      this.spawnRing(x1, y1, 6, 48 + s * 28, 1.45, 0.36 * s, 0.2, RING_KIND_SKIM);
    }
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy) || 1;
    // Perpendicular whisper drift off the fingertip trajectory.
    const side = (this.seedCounter & 1) ? 1 : -1;
    const nx = (-dy / len) * side;
    const ny = (dx / len) * side;
    this.spawnMote(
      x1 + nx * 8,
      y1 + ny * 8,
      nx * 10 + (dx / len) * 6,
      ny * 10 + (dy / len) * 6,
      1.55 + s * 0.5,
      s > 0.65,
    );
  }

  /** Subtle quiet tail-beat or feeding echo ring. */
  whisper(x: number, y: number, strength = 0.45, withMotes = false) {
    const s = clamp(strength, 0.18, 0.85);
    this.spawnRing(x, y, 8, 66 + s * 52, 2.05, 0.54 * s, 0, RING_KIND_SKIM);
    if (withMotes) {
      const a = this.nextSeed();
      for (let i = 0; i < 3; i++) {
        const ang = a + (i / 3) * TAU;
        this.spawnMote(x, y, Math.cos(ang) * 14, Math.sin(ang) * 14, 1.6, i === 0);
      }
    }
  }

  /** Advance active rings and drifting glints; sleeps automatically when empty. */
  step(dt: number) {
    if (!this.active) return;
    const stepDt = Math.min(0.1, Math.max(0, dt));
    let ringsAlive = 0;
    for (let i = 0; i < MAX_RINGS; i++) {
      const r = this.rings[i];
      if (!r.active) continue;
      r.age += stepDt;
      if (r.age >= r.duration) {
        r.active = false;
        r.env = 0;
      } else {
        ringsAlive++;
        if (r.age >= 0) {
          const u = r.age / r.duration;
          const ease = 1 - Math.pow(1 - u, 2.25);
          r.radius = r.startR + (r.maxR - r.startR) * ease;
          const fadeIn = u < 0.12 ? u / 0.12 : 1;
          const fadeOut = Math.pow(1 - u, 1.12);
          r.env = fadeIn * fadeOut * r.strength;
        } else {
          r.env = 0;
        }
      }
    }

    let motesAlive = 0;
    const drag = Math.exp(-stepDt * 1.15);
    for (let i = 0; i < MAX_MOTES; i++) {
      const m = this.motes[i];
      if (!m.active) continue;
      m.age += stepDt;
      if (m.age >= m.life) {
        m.active = false;
      } else {
        m.vx *= drag;
        m.vy *= drag;
        m.x += m.vx * stepDt;
        m.y += m.vy * stepDt;
        motesAlive++;
      }
    }

    this.activeRingCount = ringsAlive;
    this.activeMoteCount = motesAlive;
    this.active = ringsAlive > 0 || motesAlive > 0;
  }

  /**
   * Evaluate radius and smooth poetic amplitude envelope of a ring.
   * Ease-out expansion mimics ink blooming on paper or calm rain ripples slowing as they fade.
   */
  static evalRing(ring: PoeticRing): { r: number; env: number } | null {
    if (!ring.active || ring.age < 0 || ring.age >= ring.duration) return null;
    const u = ring.age / ring.duration;
    const ease = 1 - Math.pow(1 - u, 2.25);
    const r = ring.startR + (ring.maxR - ring.startR) * ease;
    const fadeIn = u < 0.16 ? u / 0.16 : 1;
    const fadeOut = Math.pow(1 - u, 1.35);
    const env = fadeIn * fadeOut * ring.strength;
    if (env < 0.05) return null;
    return { r, env };
  }
}
