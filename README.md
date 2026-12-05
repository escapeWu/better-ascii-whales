# Better ASCII Whales · DeepSeek Harness

> Fork 并深度优化自 [Chael-Chael/dsh-ascii-whales](https://github.com/Chael-Chael/dsh-ascii-whales)（基准 `v0.1.7` / `df873d4`），面向 DeepSeek Harness `^0.2.3-alpha.3`。

让鲸群游过留白，让思绪慢慢浮出水面——更轻盈、更真实、且只在空白首屏陪伴你。

[English](README.en.md) · [Fork 详细说明](FORK.md) · [上游仓库](https://github.com/Chael-Chael/dsh-ascii-whales)

## 效果演示

![Better ASCII Whales 效果演示](docs/media/demo.webp)

> 完整高清版（1440×902 · 30 FPS）：[观看 / 下载 demo.mp4](docs/media/demo.mp4)

## 相比上游的增强内容

### 1. 仅首屏渲染，进入对话自动零开销释放
- 接入 DSH 官方 `conversation.hero.frame` HOC 插槽与 `useTheme`，彻底移除挂载在 `document.body` 的全局 `MutationObserver`。
- 严格只在空白新对话首屏挂载 `<canvas>` 与输入框毛玻璃；进入任意 Agent loop 会话、历史对话或侧栏嵌入对话后，立即卸载画布、停止 rAF、解绑全部监听并清零离屏图集释放 GPU 显存。

### 2. 渲染与模拟效率大幅优化（~4× 提速，0 `fillText`）
- **单画布打包字形图集（`GlyphSheet` / `GlyphAtlas`）**：ASCII、汉字与 Kanji 模式全部采用单张离屏图集纹理 `drawImage` 批量绘制，每帧 `ctx.fillText()` 降为 `0`，Kanji 模式离屏 `<canvas>` 数量从最高数千个降至 `1` 个。
- **零拷贝网格 + 30 FPS 节流**：底纹网格改用 CSS `background-image`，消除每帧全屏 Retina 位图拷贝；画布节流至 30 FPS 并缓存 `getBoundingClientRect()` 避免 `pointermove` 同步回流。
- **光栅化加速**：每帧预计算脊柱段 AABB、逐行胶囊列区间裁剪、空间相干性 `hintK` 预热、查表着色与深内部免子采样，1440×900@2x 场景下纯 JS 每帧耗时由 ~15.1 ms 降至 **~3.5–4.3 ms**。

### 3. 双渲染模式（物理水波 / 诗意涟漪）
在 **设置 → ASCII 鲸鱼 → 显示 → 渲染模式** 中支持实时热切换，不重置鲸群位置：
- **物理水波（`physics`）**：解耦的 2D 浅水波方程（固定 ~16px 物理网格、9 点各向同性拉普拉斯算子、吸收边界、活跃包围盒与静默自动休眠），支持真干涉波纹、拖拽开尔文 V 形尾波与深水鲸背焦散提亮。
- **诗意涟漪（`poetic`）**：非物理写意模式，以预分配定长环池与漂浮微光粒子呈现缓出三叠同心圆纹与水墨留白，开销更低、节奏更从容。

### 4. 俯视鼠标 × 鲸鱼互动
- **轻移 / 停留**：吸引附近鲸鱼好奇绕游并缓缓上浮；
- **快速划过**：触发惊扰侧向急转、短暂加速与甩尾波纹；
- **点击空白水面**：投石荡开扩散波纹并留下声源诱饵，吸引鲸鱼前来兜圈；
- **轻拍鲸背**：让鲸鱼俯冲下潜并在水面荡开环纹；
- **按住拖拽**：沿轨迹划出连续水波并温和引导游向；
- **UI 防干扰**：自动忽略输入框、按钮、菜单等交互控件上的悬停与点击。

### 5. 风驱自然海浪、透视海底珊瑚礁与鲸鱼真 3D 深度
- **风驱海浪与海底珊瑚礁（`seascape` 开关）**：无交互时海面也随缓慢偏转的风向流动波脊；四周透视呈现珊瑚礁、阶梯礁盘、随暗流摇曳的海草与深海沙纹（中央输入框区域保持通透留白），并投射移动的日光焦散光斑。
- **鲸鱼 3D 下潜与投影**：引入连续深度、垂直速度、俯仰角与沿脊柱逐节传播的 `nodeDepth[20]`——下潜时鲸头先俯冲缩小变暗、尾鳍最后沉入深水，配合逐格 3D Z-buffer 遮挡、水柱衰减与按离底高度偏移的海底投射阴影。

## 安装

### 方式一：本地克隆 + 构建后安装（推荐）

```sh
git clone https://github.com/escapeWu/better-ascii-whales.git
cd better-ascii-whales
npm install --legacy-peer-deps
npm run build
```

然后在 DeepSeek Harness 的插件管理中以本地路径安装该目录（或通过 `dsh plugin` 指定本地目录），安装后在 **设置 → ASCII 鲸鱼** 中按需调整参数。

### 方式二：通过 GitHub 仓库地址安装

```sh
dsh plugin --profile web add github:escapeWu/better-ascii-whales
```

将 `web` 替换为你的目标 Web profile（仓库配置了 `prepare` 构建脚本，安装时会自动构建 `lib/`）。

## 主要设置项

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 显示海洋 | 开 | 仅在空白首屏渲染，进入会话自动停止并释放画布 |
| 渲染模式 | 物理水波 | 物理水波（2D 浅水波 PDE）/ 诗意涟漪（写意缓出同心环） |
| 海浪与海底礁石 | 开 | 无交互风驱海浪、透视海底珊瑚礁/海草、日光焦散与海底阴影 |
| 鼠标与水面互动 | 开 | 轻移上浮绕游、快划惊扰、点水投石、轻拍下潜、拖拽划水 |
| 输入框毛玻璃 | 开 | 独立控制模糊半径与不透明度 |
| 鲸鱼种类 | 座头鲸 | 座头鲸 / 虎鲸 |
| 字符风格 | ASCII | ASCII / 汉字 / Kanji（内置离线字体，支持自定义本机字体） |
| 海洋颜色 / 数量 / 大小 / 速度 / 尾迹等 | — | 保留全部外观与运动参数，偏好保存在当前浏览器 |

动画遵循系统「减少动态效果」设置，并在标签页不可见时自动暂停。

## 开发与验证

```sh
npm install --legacy-peer-deps
npm run check
```

`npm run check` 会依次执行 `tsc --noEmit`、全部单元测试（`node --test tests/*.test.mjs`）以及 `esbuild` 打包。

## 致谢与许可

- Thanks for [LINUX DO](https://linux.do/)
- 本项目 fork 自 **[Chael-Chael/dsh-ascii-whales](https://github.com/Chael-Chael/dsh-ascii-whales)**（MIT License，Copyright © 2026 Chael-Chael），完整保留上游提交历史与 [LICENSE](LICENSE)。
- 底层鱼群模拟与字符渲染源自 **[stackedlol/ascii-sharks](https://github.com/stackedlol/ascii-sharks)**；**Kanji** 样式改编自 **[michikusa404/ascii-kanji-sharks](https://github.com/michikusa404/ascii-kanji-sharks)**（MIT License，详见 [vendor/ascii-kanji-sharks/LICENSE](vendor/ascii-kanji-sharks/LICENSE)）。
- 第三方归属与内置字体许可详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 [assets/fonts/README.md](assets/fonts/README.md)。
