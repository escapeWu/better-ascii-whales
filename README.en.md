# Better ASCII Whales · DeepSeek Harness

> An optimized, interactive 3D fork of [Chael-Chael/dsh-ascii-whales](https://github.com/Chael-Chael/dsh-ascii-whales) (based on `v0.1.7` / `df873d4`), targeting DeepSeek Harness `^0.2.3-alpha.3`.

Let whales drift through the quiet, and thoughts rise to the surface — lighter, deeper, alive with wind swells, coral reefs, and 3D diving whales, rendered strictly on the blank home screen.

[中文](README.md) · [Fork Notes](FORK.md) · [Upstream](https://github.com/Chael-Chael/dsh-ascii-whales)

## Demo

![Better ASCII Whales Demo](docs/media/demo.webp)

> Full HD recording (1440×902 · 30 FPS): [Watch / Download demo.mp4](docs/media/demo.mp4)

## What's Better vs. Upstream

### 1. Hero-Only Rendering & Zero-Cost Session Teardown
- Uses the official DSH `conversation.hero.frame` HOC slot and `useTheme`, removing the global `document.body` `MutationObserver`.
- Mounts the `<canvas>` and frosted composer glass only on the blank home screen; as soon as you enter an Agent loop session or existing conversation, the canvas unmounts, rAF stops, listeners detach, and offscreen textures are cleared to release GPU memory.

### 2. ~4× Faster Rendering with Zero Per-Frame `fillText`
- **Single Packed Glyph Atlas (`GlyphSheet` / `GlyphAtlas`)**: ASCII, Hanzi, and Kanji modes all blit glyphs from a single offscreen sprite-sheet canvas via `drawImage` (`0` `fillText` calls/frame; Kanji offscreen canvases reduced from up to thousands to `1`).
- **Zero-Copy CSS Grid & 30 FPS Pacing**: Replaces per-frame full-screen Retina grid blits with CSS `background-image`, paces redraws to 30 FPS, and caches `getBoundingClientRect()` to eliminate `pointermove` layout reflows.
- **Accelerated Rasterizer**: Precomputed spine segment AABBs, per-row capsule spans, spatial-coherence segment hints, color/width LUTs, and deep-interior fast paths reduce 1440×900@2x JS frame time from ~15.1 ms to **~3.5–4.3 ms**.

### 3. Dual Render Modes (`Water physics` / `Poetic ripples`)
Live-switchable in **Settings → ASCII Whales → Display → Render mode** without resetting whale positions:
- **Water physics (`physics`)**: Decoupled 2D shallow-water PDE heightfield (~16 px physical cells, 9-point isotropic Laplacian, absorbing borders, active bounding box, automatic zero-cost sleep) with realistic wave interference, Kelvin V-wakes, and caustic highlights on submerged whales.
- **Poetic ripples (`poetic`)**: Non-physical ink-wash mode using fixed-capacity preallocated ease-out echo ring and drifting glint pools for serene minimalism and even lower draw cost.

### 4. Top-Down Pointer × Whale Interaction
- **Gentle hover**: Curious whales glide into a comfortable tangential orbit and gently surface toward the pointer.
- **Fast swipe**: Startles nearby whales into a smooth lateral bank, burst speed, and fluke ripple.
- **Click open water**: Drops a stone ripple and a temporary acoustic lure that nearby whales swim over to investigate.
- **Tap a whale's back**: Sends the whale diving smoothly into the deep while rings expand above it.
- **Click & drag**: Traces continuous wakes and softly entrains nearby fish and whale heading.
- **UI-safe**: Ignores pointer events over inputs, buttons, menus, and `[data-composer-card]`.

### 5. Ambient Wind Swells, Perspective Coral Reef & True 3D Whale Depth
- **Wind-driven swells & seabed reef (`seascape` toggle)**: Even without interaction, multi-harmonic directional wind swells drift across the surface using a 1024-entry sine LUT, while peripheral terraced coral reefs, swaying sea fans/kelp, and deep sand contours frame an uncluttered central composer band with traveling sunlit caustics.
- **3D diving kinematics & cast shadows**: Whales swim with continuous depth `z`, vertical velocity `vz`, pitch angle, autonomous diving/surfacing cycles, and per-node `nodeDepth[20]` propagation — heads dive and shrink via perspective `depthScale(z)` and `cos(pitch)` ahead of trailing flukes, with per-cell 3D Z-buffering, water-column light attenuation, and height-offset seabed cast shadows.

## Installation

### Option 1: Clone, build, and install locally (recommended)

```sh
git clone https://github.com/escapeWu/better-ascii-whales.git
cd better-ascii-whales
npm install --legacy-peer-deps
npm run build
```

Then install the local directory via DeepSeek Harness's Plugin Manager (or `dsh plugin`), and configure preferences under **Settings → ASCII Whales**.

### Option 2: Install directly from GitHub

```sh
dsh plugin --profile web add github:escapeWu/better-ascii-whales
```

Replace `web` with your target Web profile (`prepare` automatically builds `lib/` on install).

## Development & Verification

```sh
npm install --legacy-peer-deps
npm run check
```

Runs `tsc --noEmit`, the full `node:test` suite (`tests/*.test.mjs`), and the `esbuild` production bundle.

## Attribution & License

- Thanks for [LINUX DO](https://linux.do/)
- Forked from **[Chael-Chael/dsh-ascii-whales](https://github.com/Chael-Chael/dsh-ascii-whales)** (MIT License, Copyright © 2026 Chael-Chael). Full upstream commit history and [LICENSE](LICENSE) are preserved.
- Core boids/spine simulation adapts **[stackedlol/ascii-sharks](https://github.com/stackedlol/ascii-sharks)**; **Kanji** mode adapts **[michikusa404/ascii-kanji-sharks](https://github.com/michikusa404/ascii-kanji-sharks)** (MIT License, [vendor/ascii-kanji-sharks/LICENSE](vendor/ascii-kanji-sharks/LICENSE)).
- See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [assets/fonts/README.md](assets/fonts/README.md) for bundled font and third-party notices.
