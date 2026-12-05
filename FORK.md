# Fork 说明（dsh-ascii-whales）

- **上游仓库**：`https://github.com/Chael-Chael/dsh-ascii-whales.git`（remote `upstream`）
- **Fork 仓库**：`https://github.com/escapeWu/better-ascii-whales.git`（remote `origin`）
- **上游基准 commit**：`df873d4`（tag `v0.1.7`）
- **开发分支**：`feat/perf-and-hero-only`（同步快进至 `main`，保留上游完整提交历史、许可与 `THIRD_PARTY_NOTICES.md`）
- **运行基线**：DSH `^0.2.3-alpha.3`，Node `>=22`

## 本地改造内容

### 1. 仅首屏渲染（接入官方 `conversation.hero.frame` 插槽）
- 移除旧版挂载在 `document.body` 的全局子树 `MutationObserver` 与 `document.documentElement` 主题 `MutationObserver`，改用 DSH `0.2.3-alpha.3` 官方 `conversation.hero.frame` HOC 插槽（`id: 'ascii-whales'`）与标准 `useTheme` / `hero` 属性。
- 严格只在空白首屏（`hero === true` 且 `settings.enabled === true`）挂载 `<canvas>` 与输入框毛玻璃；进入任意 Agent loop session、历史对话、切换侧栏嵌入对话或关闭开关后，`<canvas>` 立即卸载、`OceanEngine.destroy()` 停止 rAF 循环、解绑全部观察器与窗口事件，并清零画布与离屏图集尺寸以释放 GPU 显存。
- 移除聊天背景与聊天毛玻璃开关（`showInChat`、`chatGlass`、`chatBlur`、`chatGlassOpacity`），`normalize()` 兼容忽略旧 `localStorage` 中的遗留字段，保留其余外观与字体偏好。

### 2. 渲染与模拟效率优化
- **单画布打包字形图集（`GlyphSheet`）**：
  - `AsciiRenderer`（ASCII / 汉字模式）在浏览器真实 Canvas 上启用单张离屏图集，每帧将 `1,300+` 次带 `maxWidth` 的 `ctx.fillText()` 降为 `0` 次，改为两阶段绘制（Pass 1 按量化色桶批量 `fillRect`，`fillStyle` 切换从 `~2,181` 降至 `~37`；Pass 2 单纹理 `drawImage` 批量贴图）。
  - `Painter`（Kanji 模式）的 `GlyphAtlas` 从「每 `(字形, 颜色)` 一个独立 `<canvas>`（最多 6,000 个）」改为单张打包图集画布。
- **鲸鱼光栅化加速**：
  - 每条鲸鱼每帧预计算 19 段脊柱几何参数与 AABB，配合逐行胶囊列区间（`rowMinC/rowMaxC`）、空间相干性 `hintK` 预热、256/512 阶查表（`bodyColorLUT`、`halfWidth` LUT）、鲸鱼轮廓保守剔除（`whaleSubsampleMayHit`）、深内部免子采样与子采样 `hits >= 3` 早停。
- **稀疏尾迹 / 热量场与零拷贝底纹网格**：
  - 网格线改由 `<canvas>` CSS `background-image` 渲染，省去每帧全屏 Retina `drawImage(bg, 0, 0)` 拷贝及约 20MB 离屏显存；`wake === 0` 或无热量事件时完全跳过对应扩散与绘制循环；移除 `drawDots` 每帧分配 `Int32Array` 及全格双遍扫描。
- **30 FPS 帧率节流与指针零回流**：
  - `OceanEngine` 将画布重绘节流至 30 FPS（在 60Hz / 120Hz ProMotion 屏幕上减少 50%–75% 的 CPU/GPU 帧开销，同时保持游动速度与墙钟一致）。
  - 缓存 `getBoundingClientRect()`，避免 `pointermove` 触发强制同步布局；`World.stepFish` 预计算鲸鱼包围盒与三角函数并减少冗余 `Math.hypot`/`Math.sqrt`。

### 3. 双渲染模式（物理水波 / 诗意涟漪）与鼠标 × 鲸鱼互动
- **物理水波模式（`renderMode: "physics"`，`vendor/ascii-sharks/ripples.ts`）**：
  - 采用与显示栅格解耦的固定 ~16px 物理网格（上限 `128×84`，1440×900 下为 `91×58`），9 点各向同性拉普拉斯算子（消除 45° 菱形伪影）、边界吸收阻尼、活跃包围盒裁剪与静默自动休眠（单步耗时 ~0.25 ms，静止 0 开销）。
  - ASCII 模式按波前梯度切线绘制方向字符（`- ~ = | : / \ ·`），汉字/Kanji 模式映射为水纹字表（`丶 氵 纹/紋 波 涟/漣 漪`），全程复用单张 `GlyphSheet` / `GlyphAtlas` 零 `fillText` 绘制。
  - 俯视深度分层：深水鲸背叠加水面波峰焦散提亮（复用既有量化色桶零额外 draw call），下潜中的深水鲸鱼允许强波峰覆画于鲸背之上。
- **诗意涟漪模式（`renderMode: "poetic"`，`vendor/ascii-sharks/poetic.ts`）**：
  - 非物理写意实现：跳过 2D 波动方程与全格尾迹高斯模糊，改用固定容量预分配环池（16 环）与微光粒子池（36 枚）按周长稀疏投影，开销更低、零每帧堆分配、静默时 0 开销。
  - 点击水面绽放缓出三叠同心圆环与漂浮微光，轻移/拖拽如指尖拂水步步生纹，轻拍鲸背荡开双层月晕；ASCII 模式以 `( ) ~ - / \ : · * +` 勾勒通透弧线，汉字/Kanji 模式全部采用内置 `Whales Hanzi` 字体子集的书法水墨笔触（`一 丨 丿/ノ 丶 〜 、 汐 氵 水 浪 潮`），并在环纹掠过深水鲸背时叠加 O(1) 月光晕。
  - 鲸鱼互动同步进入从容舒缓节奏（更宽的绕游半径、柔和惊扰与更长声源余韵）。
- **配置中心切换与鼠标互动（`world.ts` + `engine.ts` + `src/client.tsx`）**：
  - 在 DSH 设置 → ASCII 鲸鱼 → 显示分组下提供「渲染模式（物理水波 / 诗意涟漪）」实时热切换（不重置鲸群位置）、「海浪与海底礁石（`seascape`）」及「鼠标与水面互动（`interactive`）」开关。
  - 自动屏蔽输入框/按钮/菜单等交互控件上的点击与悬停触发。

### 4. 风驱海浪、透视海底珊瑚礁与鲸鱼 3D 深度下潜
- **风驱海浪与海底珊瑚礁（`vendor/ascii-sharks/seascape.ts`）**：
  - 无交互时持续运行多谐波定向行波（主涌浪 + 交叉风浪 + 慢速波群包络），采用 1024 项正弦查表与逐行相位步进（零每格三角函数调用、零每帧堆分配），在 `physics` / `poetic` 两种渲染模式下呈现随风飘移的浪脊与透射到深水区/礁石上的焦散光斑。
  - 视口尺寸变化时一次性程序生成稀疏海底珊瑚礁群落（中央输入框留白、四周阶梯礁盘 + 珊瑚丛 + 随暗流摇曳的海草 + 深海沙纹），ASCII / 汉字 / Kanji 全部严格使用内置字体子集。
- **鲸鱼真 3D 深度与下潜投影（`world.ts` + `renderer.ts` + `painter.js`）**：
  - 引入连续 3D 深度 `depth`、垂直速度 `vz`、俯仰角 `pitch` 与沿脊柱逐节传播的 `nodeDepth[20]` 及自主下潜/上浮周期（轻拍鲸背触发深潜、轻移悬停触发上浮）。
  - 结合俯视透视缩放 `depthScale(z)`（水面 `1.0×` → 深潜 `~0.55×`）与俯仰缩短 `cos(localPitch)`，下潜时鲸头先缩窄变暗、尾鳍滞后入水并激起余波；同步实现逐格 3D Z-buffer 遮挡、水柱光衰减与深水柔化对比度、水面浪脊覆画于深潜鲸背之上，以及按离底高度偏移的海底投射阴影。

## 挂载与重载

- **首次挂载**（绝对路径 link，先卸载旧 npm 包）：
  - 先通过 `plugin_manager` `remove_bundle` 卸载旧的 npm 版 `dsh-ascii-whales`；
  - 再通过 `plugin_manager` `install_bundle` 安装 `<path-to-better-ascii-whales>`（安装前须先 `npm run build` 生成 `lib/`）。
- **修改后重载**：执行 `npm run build` 后，调 `plugin_manager` `set_plugin`（`target: "include:ascii-whales"`, `enabled: true`）触发重载/HMR。

## 验证命令

```bash
npm run check
```
