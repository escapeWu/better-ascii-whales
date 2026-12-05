import type { RenderMode } from "./poetic";
import { AsciiRenderer } from "./renderer";
import { World, type SharkSpec } from "./world";

import { Painter } from "../ascii-kanji-sharks/painter.js";

const STEP = 1 / 60;
const MAX_STEPS = 4;
/** Cap canvas redraws at 30 FPS (smooth on discrete 8-10 px cells, 50-75% less GPU/CPU on 60/120 Hz screens). */
const TARGET_FPS = 30;
const RENDER_INTERVAL_MS = 1000 / TARGET_FPS - 0.5;

/**
 * Wires World + AsciiRenderer to a canvas: fixed-timestep loop, 30 FPS render
 * pacing, cached bounds, resize, pointer input, pausing off-screen, and
 * prefers-reduced-motion.
 */
export class OceanEngine {
  private world: World;
  private renderer: AsciiRenderer | Painter;
  private raf = 0;
  private last = 0;
  private lastRender = -Infinity;
  private acc = 0;
  private visible = true;
  private dirty = true;
  private rect = { left: 0, top: 0, width: 0, height: 0 };
  private rectDirty = true;
  private lastPtrX = 0;
  private lastPtrY = 0;
  private lastPtrTime = 0;
  private hasPtrSample = false;
  private lastSkimX = 0;
  private lastSkimY = 0;
  private hasSkimSample = false;
  private reducedMotion: MediaQueryList;
  private resizeObserver: ResizeObserver;
  private intersectionObserver: IntersectionObserver;
  private disposed = false;

  constructor(private canvas: HTMLCanvasElement, sharks?: SharkSpec[], private speed = 1, dark = false, gridScale = 1, gridOpacity = .05, fishCount?: number, wake = 1, color = '#4d6bfe', glyphMode: 'ascii' | 'hanzi' | 'kanji' = 'ascii', colorfulShimmer = false, eyeColor: 'primary' | 'black' | 'white' = 'primary', bodySwing = 1, turnAgility = 1, tailFrequency = 1, interactive = true, renderMode: RenderMode = 'physics', seascape = true) {
    this.world = new World(sharks, fishCount);
    this.world.interactive = interactive;
    this.world.renderMode = renderMode;
    this.renderer = glyphMode === 'kanji' ? new Painter(canvas, gridScale) : new AsciiRenderer(canvas, dark, gridScale, gridOpacity, wake, glyphMode);
    if (this.renderer instanceof AsciiRenderer) this.renderer.setTheme(dark, gridOpacity, wake, color, colorfulShimmer, eyeColor, renderMode, seascape);
    else this.renderer.setTheme(dark, gridOpacity, wake, color, eyeColor, renderMode, seascape);
    this.renderer.bodySwing = bodySwing;
    this.world.turnAgility = turnAgility;
    this.world.tailFrequency = tailFrequency;
    this.renderer.setFontFamily(getComputedStyle(canvas).fontFamily);
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.intersectionObserver = new IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      this.schedule();
    });
    this.intersectionObserver.observe(canvas);

    this.reducedMotion.addEventListener("change", this.onMotionPreference);
    window.addEventListener("pointermove", this.onPointerMove, { passive: true });
    window.addEventListener("pointerdown", this.onPointerDown, { passive: true });
    window.addEventListener("pointerup", this.onPointerUp, { passive: true });
    window.addEventListener("pointercancel", this.onPointerUp, { passive: true });
    document.documentElement.addEventListener("pointerleave", this.onPointerLeave);
    window.addEventListener("blur", this.onPointerLeave);
    document.addEventListener("visibilitychange", this.scheduleVisibility);

    this.resize();
    // Canvas text can't trigger a webfont load; redraw the still frame when it arrives.
    document.fonts?.load(`${glyphMode !== 'ascii' ? 400 : 600} 16px ${getComputedStyle(canvas).fontFamily}`, glyphMode !== 'ascii' ? '鲸目鳍尾鮫鰓鰭鰯鰊鯵鯖' : 'S8@').then(() => {
      if (this.disposed) return;
      this.renderer.setFontFamily(getComputedStyle(canvas).fontFamily);
      this.dirty = true;
      if (this.reducedMotion.matches) this.drawStill();
    }).catch(() => { /* Canvas keeps the system fallback if font loading is blocked. */ });
    this.schedule();
  }

  destroy() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.resizeObserver.disconnect();
    this.intersectionObserver.disconnect();
    this.reducedMotion.removeEventListener("change", this.onMotionPreference);
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerdown", this.onPointerDown);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.removeEventListener("pointercancel", this.onPointerUp);
    document.documentElement.removeEventListener("pointerleave", this.onPointerLeave);
    window.removeEventListener("blur", this.onPointerLeave);
    document.removeEventListener("visibilitychange", this.scheduleVisibility);
    this.renderer.dispose();
  }

  setAppearance(speed: number, dark: boolean, gridOpacity = .05, wake = 1, color = '#4d6bfe', colorfulShimmer = false, eyeColor: 'primary' | 'black' | 'white' = 'primary', bodySwing = 1, turnAgility = 1, tailFrequency = 1, interactive = true, renderMode: RenderMode = this.world.renderMode, seascape = true) {
    this.speed = speed;
    this.renderer.bodySwing = bodySwing;
    this.world.turnAgility = turnAgility;
    this.world.tailFrequency = tailFrequency;
    this.world.interactive = interactive;
    this.world.renderMode = renderMode;
    if (!interactive) {
      this.world.pointer.active = false;
      this.world.pointer.down = false;
      this.world.lures.length = 0;
    }
    if (this.renderer instanceof AsciiRenderer) this.renderer.setTheme(dark, gridOpacity, wake, color, colorfulShimmer, eyeColor, renderMode, seascape);
    else this.renderer.setTheme(dark, gridOpacity, wake, color, eyeColor, renderMode, seascape);
    this.dirty = true;
    if (this.reducedMotion.matches) this.drawStill();
  }

  private scheduleVisibility = () => {
    this.rectDirty = true;
    this.schedule();
  };

  private resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    this.rectDirty = false;
    if (rect.width < 1 || rect.height < 1) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer.resize(rect.width, rect.height, dpr);
    this.world.resize(rect.width, rect.height, this.renderer.cellWidth, this.renderer.cellHeight);
    this.dirty = true;
    if (this.reducedMotion.matches) this.drawStill();
  }

  private schedule() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.disposed || !this.visible || document.hidden || this.reducedMotion.matches) return;
    this.last = performance.now();
    this.lastRender = -Infinity;
    this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (now: number) => {
    this.raf = 0;
    if (this.disposed || !this.visible || document.hidden || this.reducedMotion.matches) return;
    const elapsedMs = now - this.last;
    // Pace rendering to TARGET_FPS unless dirty (resize/theme/click), keeping simulation dt exact.
    if (!this.dirty && now - this.lastRender < RENDER_INTERVAL_MS) {
      this.raf = requestAnimationFrame(this.frame);
      return;
    }
    const dt = Math.min(0.1, Math.max(0, elapsedMs / 1000));
    this.last = now;
    this.lastRender = now;
    this.acc += dt * this.speed;
    let steps = 0;
    const maxSteps = Math.ceil(MAX_STEPS * Math.max(1, this.speed));
    while (this.acc >= STEP && steps < maxSteps) {
      // Keep tail rhythm in wall time, calibrated to the original 0.65x cruise.
      this.world.step(STEP, STEP * 0.65 / this.speed);
      this.acc -= STEP;
      steps++;
    }
    if (steps === maxSteps) this.acc = 0;
    if (steps > 0 || this.dirty) {
      this.dirty = false;
      this.render(dt * this.speed);
    }
    this.raf = requestAnimationFrame(this.frame);
  };

  private render(dt: number) {
    this.renderer.render(this.world, dt);
  }

  /** Reduced motion: let the ecosystem settle, then show a single frame. */
  private drawStill() {
    if (this.world.time < 4) {
      for (let i = 0; i < 240; i++) this.world.step(STEP, STEP * 0.65 / this.speed);
    }
    this.render(STEP);
  }

  private onMotionPreference = () => {
    if (this.reducedMotion.matches) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.drawStill();
    } else {
      this.schedule();
    }
  };

  private toLocal(e: PointerEvent) {
    if (this.rectDirty || this.rect.width < 1) {
      const rect = this.canvas.getBoundingClientRect();
      this.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      this.rectDirty = false;
    }
    const rect = this.rect;
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const inside = x >= 0 && y >= 0 && x <= rect.width && y <= rect.height;
    return { x, y, inside };
  }

  private isInteractiveTarget(target: EventTarget | null) {
    if (!target || typeof (target as Element).closest !== "function") return false;
    return (target as Element).closest(
      'input, textarea, select, button, a, label, [contenteditable="true"], [role="button"], [role="textbox"], [role="menu"], [role="dialog"], [data-composer-card]'
    ) !== null;
  }

  private onPointerMove = (e: PointerEvent) => {
    const { x, y, inside } = this.toLocal(e);
    const p = this.world.pointer;
    const overUI = this.isInteractiveTarget(e.target);
    p.x = x;
    p.y = y;

    if (!inside || overUI || e.pointerType === "touch") {
      p.active = false;
      this.hasPtrSample = false;
      this.hasSkimSample = false;
      return;
    }

    p.active = true;
    const now = performance.now();
    if (this.hasPtrSample) {
      const dtSec = Math.max(0.004, Math.min(0.15, (now - this.lastPtrTime) / 1000));
      const ivx = (x - this.lastPtrX) / dtSec;
      const ivy = (y - this.lastPtrY) / dtSec;
      const alpha = 0.45;
      p.vx = (p.vx ?? 0) * (1 - alpha) + ivx * alpha;
      p.vy = (p.vy ?? 0) * (1 - alpha) + ivy * alpha;
      p.speed = Math.hypot(p.vx, p.vy);
    }
    this.lastPtrX = x;
    this.lastPtrY = y;
    this.lastPtrTime = now;
    this.hasPtrSample = true;

    if (!this.reducedMotion.matches && this.world.interactive) {
      if (!this.hasSkimSample) {
        this.lastSkimX = x;
        this.lastSkimY = y;
        this.hasSkimSample = true;
      } else {
        const moveDist = Math.hypot(x - this.lastSkimX, y - this.lastSkimY);
        if (p.down && moveDist >= 8) {
          this.world.drag(this.lastSkimX, this.lastSkimY, x, y, p.speed ?? 0);
          this.lastSkimX = x;
          this.lastSkimY = y;
        } else if (!p.down && moveDist >= 18) {
          this.world.skim(this.lastSkimX, this.lastSkimY, x, y, p.speed ?? 0);
          this.lastSkimX = x;
          this.lastSkimY = y;
        }
      }
    }
  };

  private onPointerDown = (e: PointerEvent) => {
    this.rectDirty = true;
    if (this.isInteractiveTarget(e.target)) return;
    const { x, y, inside } = this.toLocal(e);
    if (inside && !this.reducedMotion.matches) {
      const p = this.world.pointer;
      p.x = x;
      p.y = y;
      p.down = true;
      this.lastSkimX = x;
      this.lastSkimY = y;
      this.hasSkimSample = true;
      this.world.splash(x, y);
      this.dirty = true;
    }
  };

  private onPointerUp = () => {
    this.world.pointer.down = false;
    this.hasSkimSample = false;
  };

  private onPointerLeave = () => {
    const p = this.world.pointer;
    p.active = false;
    p.down = false;
    p.vx = 0;
    p.vy = 0;
    p.speed = 0;
    this.hasPtrSample = false;
    this.hasSkimSample = false;
  };
}
