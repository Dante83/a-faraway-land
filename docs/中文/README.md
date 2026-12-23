[🇬🇧 English](../../README.md) · [🌍 中文 ▾](../README.md)

# A-Faraway-Land

A-Faraway-Land（*a-land*）是一个面向 [A-Frame Web Framework](https://aframe.io/) 的**流式地形与世界构建器**。你在类似绘画软件的桌面编辑器中构建世界（山丘、纹理、道路、河流、树木、灯光、风以及这一切的声音），点击 **Compile Land**，然后用一个 `<a-land-terrain>` 标签把结果放进任意页面。土地会随摄像机向外流式加载，因此世界可以绵延数公里，同时仍能在片刻之间开始绘制。

**🌄 在线体验:** [探索演示世界](https://code-panda.com/examples/a-starry-sky/v1.3.0/explorer?scene=today)（在浏览器中打开）。它并非专为 a-land 制作，但展示了许多功能。

> **警告：** 这是一个高负载的实时渲染器。它面向性能相当强的桌面 GPU（RTX 4070 及以上）设计，并不适用于手机。

**显卡要求：**你的浏览器必须报告至少 32 个纹理单元（`MAX_TEXTURE_IMAGE_UNITS`）。WebGL2 只保证 16 个，在只有 16 个单元的设备上，场景的部分内容将无法绘制。可在 [webglreport.com](https://webglreport.com/?v=2) 的“Max Texture Image Units”一项查看。

几乎所有内容都在**编辑器内**配置，编辑器自带一本内置文档（**帮助 ▸ 文档**）。本 README 只涵盖如何让编辑器运行起来、如何把世界放到页面上，以及少数只能在 HTML 中设置的选项。

## 与其他库协同工作

a-land 可以独立运行。同系列库都是可选的，每个库都会自动找到其他库，并无需额外配置即可开启对应功能。它们的设置写在各自的 README 中，而不在这里。

| 库 | 为世界增加的内容 |
| --- | --- |
| [`<a-starry-sky>`](https://github.com/Dante83/A-Starry-Sky) | 太阳、月亮、星星、云和大气。a-land 从天空获取光照，天空中的云会在大地上投下阴影。 |
| [`<a-restless-ocean>`](https://github.com/Dante83/a-water) | 海洋、湖泊、河流、瀑布和浪花，依据你在编辑器中绘制的水体呈现。 |
| [echo-engine](https://github.com/Dante83/echo-engine) | 空间音频：风、水、脚步声和环境声，由土地自身的信息驱动。 |

没有天空时，a-land 会根据世界自带的 `map.json` 构建一个简单的太阳和环境光。

### 访客的化身

每个编译后的世界都为访客的化身预留了一个空位：`<a-avatar-slot></a-avatar-slot>`。
在你自己的页面上，把这一个标签加到 `<a-scene>` 内即可（`spawn="<pin id>"` 用于选择出生点）；它随 a-land 包一同提供，无需其他东西。
它本身不做任何事。当访客带来一个化身系统时（例如 [a-loveable-avatar](https://github.com/Dante83/a-loveable-avatar) 浏览器扩展），该系统会占用这个空位，化身会出现在世界的第一个**出生点**（或 URL 中的 `?spawn=<id>`），世界自带的飞行摄像机随即让位，使访客的按键控制化身。按 **F** 可在世界的自由摄像机与化身之间切换。

要告知访客，可在 Project Properties ▸ Loading screen 中开启 **Show avatar support badge**：加载画面左下角会出现一个小标签 "supports a-loveable-avatar v0.1.0"。默认关闭。无论如何，世界都不会去查找、也无法检测化身扩展；引入化身始终是访客自己的行为。

访客会留下**脚印**。其化身的接触点（`api.contacts`）会在松软的地面上压出真实的脚印，这些脚印会以各材质自身的速度回弹（草地几秒钟，泥土和雪则较慢），并在访客身后的 `footprint-hold` 秒内（默认 300；设为 0 则保留各材质自身的回弹）逐渐淡去，平滑消失而非突然消失；你走过的足迹在一段时间内回来时依然存在。脚印的深浅由地面自身的规则决定：其材质的 `surfaceType`（沙、雪、泥……）以及任何运动覆盖，并按访客体重分摊到脚掌面积上计算（化身也可自行缩放脚印，即 a-loveable-avatar 的 Footprint depth）。地形上的 `api.footprints()` 会列出最近的脚印，包括是什么造成的、落在什么地面上以及有多深。如果化身系统会烘焙其鞋底（a-loveable-avatar 会根据脚上的东西来做），它留下的脚印就有自己的形状：鞋底花纹、脚跟与脚掌、没有足弓的赤脚趾，四周的墙壁会随地面塌陷（干沙会微微隆起，雪则保持清晰），被挤开的地面会堆在周围。湿润的鞋底即使踩在石头上也会留下水痕，在多孔地面上颜色更深，在密封地面上则发亮，约半分钟后干透。
在 `<a-land-terrain>` 上设置 `footprints="false"` 可关闭以上所有效果。其数据结构见 a-loveable-avatar 的 `docs/a-land-avatar-contract.md` 第 5a 节。

访客的火把或提灯从世界借用光线：`land-terrain` 的 `api.addDynamicLight({ type:
'spot', candela, angle, kelvin })` 会从一个小型固定光源池中借出一盏灯，因此打开它时世界的材质不会重新编译。被借出的聚光灯可以携带访客自己的光束图案（`cookie: { size, data }`，普通字节：火把的热点、散射光和光环），并在空气中绘制一道光柱，在晴朗的夜晚较淡，在雾中则较为明显（`beam` 用于缩放强度，设为 0 则没有光柱）。池中的一盏聚光灯归火把所有：它携带图案，并从放置的物体投射阴影，开启期间每帧重绘（在 `<a-land-terrain>` 上设置 `dynamic-shadows="false"` 可禁止这一点）。光源池的灯从一开始就在场景中（`dynamic-lights`，默认为 true），因此世界的着色器只需一次性带着这些灯编译，打开火把也不会重新编译任何东西；`dynamic-lights="false"` 则改为在首次请求时才构建它们。火把开启时，其光亮会计入世界的曝光测光，依据被照亮区域占视野的比例计算（使用流明而非峰值），因此聚焦的热点是耀眼的光斑，泛光则是昏暗的光晕，而小片区域不会让周围的月光之夜陷入黑暗。在夜空下，火把还会按照适应后的眼睛所见的方式绘制，亮度作为亮度的幂次计算（`EXPOSURE.PERCEIVE`，0.35），因此一盏 1500 cd 的火把在月光照耀的原野上是一块明亮的光斑，而不是一片白茫茫、把月亮也淹没的眩光（`DynamicLights.EXPOSURE`，可实时编辑）。`api.raycast(origin, dir, maxDist)` 可回答一条射线首先击中什么：是地面，还是放置物体的碰撞形状，这正是把火把对准一棵树的方式。世界（以及 a-starry-sky）还可以通过一个普通事件向访客的眼睛讲述世界：`sceneEl.emit('avatar-senses', { glare, wind, drowsiness, startle, at })`；没有任何东西会回应它，因此它不会透露谁在访问。

a-land 不包含任何化身代码。该空位是一个小型 DOM 约定，记录在 `src/js/runtime/components/aland-avatar-slot.js` 的顶部；化身的行走、涉水与游泳，使用的正是每个同系列库都在使用的那些 `land-terrain` 查询（`getGroundAt`、`getWaterAt`、`resolveBody`、`contacts`……）。

## 前提条件

* 支持 WebGL2 的桌面浏览器。
* 在展示你世界的页面上，需要 [A-Frame](https://aframe.io/) **1.7.0+**。
* 运行编辑器需要：[Node.js](https://nodejs.org/)（其中包含 npm）。

## 设置编辑器

编辑器是位于 `editor/` 中的一个 Vite 应用。启动它最简单的方式是使用该文件夹中的运行脚本，它会在首次运行时安装依赖，然后启动编辑器：

```bash
cd editor
./run.sh        # macOS / Linux
run.bat         # Windows
```

> **在 Linux（或 macOS）上？** 请先运行一次 `chmod +x run.sh`。下载或解压项目时，常常会丢失“可执行”权限，若没有它，shell 会回复 `Permission denied`，而编辑器无法启动。

如果你安装了 [pnpm](https://pnpm.io/)，它会优先使用 pnpm，否则回退到 npm，因此你只需要 [Node.js](https://nodejs.org/)。如果你更喜欢手动操作，请在 `editor/` 文件夹中运行 `npm install`，然后运行 `npm run dev`（或 `pnpm install` 然后 `pnpm dev`）。

打开 Vite 打印的地址（通常是 `http://localhost:5173`）。你会进入**起始页**，在这里可以创建**新建项目**，或打开已有项目。

若要在编辑器中播放音频，请将 [echo-engine](https://github.com/Dante83/echo-engine) 仓库与本仓库放在同一级目录下（`../echo-engine`）；开发服务器会自动挂载它。没有它，编辑器可以使用，但会是静音的。

### 你的世界存放在哪里

世界是**你拥有的文档**，保存在仓库之外。默认情况下，每个项目是 `~/Documents/webland/a-faraway-project/<name>/` 下的一个文件夹，其中包含 `<name>.aland`（你打开的文件）以及地形瓦片、纹理、对象和设置。若要存放在别处，请在启动编辑器前设置环境变量：

```bash
cd editor
ALAND_PROJECTS_ROOT=/path/to/my/worlds ./run.sh
```

也可以在起始页中于任意文件夹里创建项目，或从中导入项目。

### 你的第一个世界

1. 在起始页点击 **新建项目**（或 **文件 ▸ 新建项目…**）。为其命名，选择文件夹和世界大小。大小是永久的，所以请选一个你能接受的大小。
2. 使用 **Geometry** 工具雕刻地形，用 **Paint** 绘制，用 **Objects** 放置树木和道具。**帮助 ▸ 文档**中有每种模式的导览。
3. 边做边保存。每一步的编辑都可以撤销。
4. **文件 ▸ 编译地形…** 会把世界烘焙成项目内一个独立的 `dist/` 文件夹：瓦片、光照、水体、navmesh，以及一个可直接打开的 `index.html`。

## 在页面上展示世界

Compile Land 会在 `<project>/dist/index.html` 写入一个完整的页面。将该文件夹部署到任意静态主机并打开即可，或者把它的写法复制到你自己的页面中。运行时就是普通的 `<script>` 标签；使用处无需 npm。

使用合并包的最小页面：

```html
<script src="https://aframe.io/releases/1.7.0/aframe.min.js"></script>
<script src="path/to/a-land.v0.1.0.js"></script>

<a-scene light="defaultLightsEnabled: false"
         shadow="type: pcfsoft"
         renderer="antialias: true; sortTransparentObjects: true; toneMapping: ACESFilmic">

  <a-land-terrain src="./map.json"></a-land-terrain>

  <a-camera position="500 160 500"
            wasd-controls="acceleration: 200"
            aland-fly-controls="speed: 120"
            look-controls="reverseMouseDrag: true"></a-camera>
</a-scene>
```

`src` 指向世界的 `map.json`。地形*就是*世界的坐标系，因此不要设置它的 `position`；你通过移动摄像机来移动。每一帧，瓦片都会围绕摄像机流式加载。

### 纹理压缩（可选）

Compile Land 可以将世界的纹理打包为 GPU 压缩格式（Basis Universal，访客的 GPU 以 BC7 或 ASTC 的形式保存），这样可以节省**四分之三的显存**：对于 30 种 2048² 的地形材质，约需 640 MB，而非 2.5 GB；对于一张 8K 模型纹理，约需 5 MB，而非约 340 MB（压缩纹理的尺寸上限也为 2048 px）。这正是防止大型世界卡顿的关键。代价在于下载：压缩纹理比 WebP/JPEG 原件的文件更大。因此这是一项选择，可在每个项目的 **新建项目** 和 **Project Properties ▸ Texture compression** 中设置，也可在每个对象的 **Configure** 面板中单独设置：

| 级别 | 下载量（相对于 Off） | 显存 | 画质 |
| --- | --- | --- | --- |
| Off | 1× | 完整 | 原件（与以前的构建相同） |
| Small | ≈1× | ¼ | 颜色稍显柔和，法线贴图可能出现块状，非常精细的细节可能模糊 |
| Balanced（默认） | ≈1.5× | ¼ | 与 Small 相似，但法线贴图为完整质量 |
| Best quality | ≈5× | ¼ | 与原件一样好 |

下载比例是在典型的真实纹理上测得的，会随内容而变化。地形材质遵循项目的级别（每种贴图类型是一个纹理数组文件）。带透明度的纹理（树叶、栅栏）始终保持原样发布，因为运行时要读取它们的像素来决定如何裁剪。每次构建都会在压缩文件旁保留普通文件（`<model>-fallback.glb`、材质 PNG），仅当访客的浏览器无法使用压缩版本时才会获取它们。

运行编辑器的机器需要一个 KTX2 编码器，位于 `PATH` 中；对象纹理还需要 ffmpeg（尺寸优化步骤已在使用它）：

- 来自 [Basis Universal](https://github.com/BinomialLLC/basis_universal) 的 `basisu`（1.16 或更高版本）
- 来自 [KTX-Software](https://github.com/KhronosGroup/KTX-Software) 的 `toktx` 或 `ktx`（4.x）

若两者都没有，每个级别都会按 Off 构建。运行 `node editor/scripts/bake-ktx2.mjs --probe` 可查看编译将使用哪个编码器。

### 主机上的缓存

Compile Land 发布的每个文件都以其自身内容进行版本标记（`…?b=<hash>`），因此重新构建后，回访的访客只会下载实际发生变化的文件。你的主机可以将这些文件缓存任意长的时间。三个入口文件不带版本号，应当不做缓存（或每次重新验证）地提供：`index.html`、`map.json` 和 `objects.json`。

### 对象按距离流式加载

编译后的世界会在摄像机需要时才下载放置的模型。带有 LOD 级别的模型（在其 Configure 面板中设置）会先加载最粗略的级别，随着你靠近再在需要之前稍早一点获取更精细的级别。当较精细的级别远离你时，它们会在内存预算下被再次丢弃（`ALand.runtime.ObjectScene.STREAM.budgetMB`，默认 1024）。最近副本远超绘制距离的模型，会等到你进入其可达范围后才加载。

## 配置

大多数设置在编辑器中决定，并烘焙进 `map.json`。下面的属性是你在标签上设置的，且全部为可选。

| 属性 | 默认值 | 说明 |
| --- | --- | --- |
| `src` | `''` | 世界 `map.json` 的 URL。 |
| `lod-bands` | `20, 40, 80, … 5120` | 每个细节级别的最大距离（米），从最近开始，严格递增。对于更大的世界或更远的视野，可扩展此列表。 |
| `dynamic-shadows` | `true` | 访客的火把是否可以从放置的对象投射阴影：一张 1024 px 阴影贴图，在此类火把开启期间每帧重绘。 |
| `dynamic-lights` | `true` | 加载世界时是否构建访客光源池。`false` 则改为在首次请求时构建。 |
| `footprints` | `true` | 访客的接触点是否留下脚印（湿润的鞋底是否留下水迹）。 |
| `footprint-hold` | `300` | 脚印最多持续的秒数，之后会淡出。`0` 保留各材质自身的回弹（雪会保持一小时）。 |
| `min-lod` | `-4` | 最精细的细节级别。每降低一级，近摄像机的顶点间距减半（且需要更多三角形）。若降低它，请在 `lod-bands` 前面加入一个区间，使只有近处区域被加密。 |
| `patch-resolution` | `128` | 每个地形补丁的顶点网格。全局设置：只有页面上的第一个地形能设置它。 |
| `sun` | `auto` | `auto` 在没有其他内容定义光源时，根据 `map.json` 构建太阳光和环境光，若 `<a-starry-sky>` 存在则让位。`off` 从不改动光源。 |
| `detail-fade`、`repeat-fade`、`pom-fade` | 自动推导 | 以米为单位的 `"start,end"` 距离，用于淡出材质细节、平铺纹理重复和视差遮蔽。留空则根据世界的大小自动推导。 |

例如，一个两倍于默认视野大小的世界，其光源保持不变：

```html
<a-land-terrain src="./map.json"
                lod-bands="20, 40, 80, 160, 320, 640, 1280, 2560, 5120, 10240"
                sun="off"></a-land-terrain>
```

### 风

风是根据世界中所有设置为摇摆的对象烘焙而成的。以下属性设定了它们摇摆所处的天气。天气与风格属性（`wind-speed`、`wind-dir`、`wind-gust`、`wind-variability`、`wind-time-scale`、`wind-style`、`wind-style-amp`）可以实时修改；`wind`、`wind-hour` 和 `wind-resolution` 在世界加载时读取。

同一股风也驱动声音。[echo-engine](https://github.com/Dante83/echo-engine) 会读取这一风场，以决定风听起来是什么样子，因此改变 `wind-speed` 或 `wind-dir` 既会改变你看到的，也会改变你听到的。

| 属性 | 默认值 | 说明 |
| --- | --- | --- |
| `wind` | `auto` | `auto` 在有东西摇摆时运行风场；`off` 从不分配它。 |
| `wind-speed` | `5.5` | 10 m 高处的下午平均风速，单位 m/s。5.5 为和风，11 为强风，20 以上为大风。 |
| `wind-dir` | `270` | 风*来自*的方位，单位为度。270 为西风。 |
| `wind-gust` | `1` | 掠过草地的大型缓慢阵风的强度。 |
| `wind-variability` | `0.4` | 天气逐日变化的程度，以 `wind-speed` 的比例表示。`0` 则每天重复同一天。 |
| `wind-style` | `physical` | `physical` 为不规则、接近真实植物的运动；`stylised` 为规则、熟悉的摇摆。 |
| `wind-style-amp` | `0.30` | `stylised` 摇摆对运动的调制强度。对 `physical` 无效。 |
| `wind-time-scale` | `1` | 每真实秒对应的世界秒数。加快白昼而不加快风。 |
| `wind-shadow-rate` | `10` | 摇摆的树木和草的阴影每秒重绘的次数。`10` 呈现连续的摇摆，`4`–`5` 呈现轻柔的颤动，`0` 则阴影保持静止。每次更新都会重新渲染太阳的物体阴影级联，因此这是用 GPU 时间换取流畅度，并且只有在有摇摆物体投射阴影时才会产生开销。可实时修改。编辑器将其设为 `0`。 |
| `wind-hour` | `14` | 世界时钟开始的时刻（小时）。黎明前风最为平静。 |
| `wind-resolution` | `512` | 每个区段边缘的风场纹素数。`1024` 可在 4 倍内存下覆盖更远的距离。 |

来自西南偏西方向的暴风雨傍晚，风势渐强，白昼流逝加快：

```html
<a-land-terrain src="./map.json"
                wind-speed="14"
                wind-dir="250"
                wind-gust="1.5"
                wind-hour="18"
                wind-time-scale="8"></a-land-terrain>
```

阴影与植物是两幅不同的画面，因此摇摆的棕榈树的阴影只有在重绘时才会移动。`wind-shadow-rate` 设定重绘的频率。在较弱的 GPU 上请将其调低：

```html
<a-land-terrain src="./map.json" wind-shadow-rate="5"></a-land-terrain>
```

世界运行期间，也可以通过脚本修改天气属性：

```js
const land = document.querySelector('a-land-terrain');
land.setAttribute('wind-speed', 20);   // 大风，风声也随之增强
land.setAttribute('wind-dir', 90);     // 现在是东风
```

## 从源码构建

版本号位于 `src/python/version.txt`（内容仅为 `0.1.0`）。编辑它并运行 `python3 src/python/make-combined.py`。该命令会写出带版本号的 `.js`/`.min.js`，覆盖稳定的 `.master.js`/`.master.min.js` 副本，并从 `dist/` 中删除上一版本的文件。

## 运行测试

测试位于 `tests/` 之下，每个子系统一个文件夹，大多数都有各自的 `run.sh`。编辑器还有两项快速检查：

```bash
cd editor
npm run check-docs   # 文档手册完整且结构正确
npm run check-i18n   # 每种界面语言都包含每个字符串
```

## 作者
* **David Evans / Dante83**：*主要开发者*
* **Claude（Anthropic）**：*编码伙伴与 AI 贡献者*

### 来自 Dante83 的说明 🧒

你好呀，希望读到这一小段话时，你正元气满满、兴致勃勃。Claude 和我为打造 a-faraway-land 付出了很多努力，常常从某天早上 9 点一直干到另一天凌晨 3 点。别担心，这是一份出于热爱的工作——就像和一位机器人朋友一起造火箭飞船。可能还有一些褶皱需要抚平，有些火箭也许会在发射台上“轰”地炸掉，毕竟这是这套代码的 0.1.0 版本；与此同时，我们还对配套库 A-Restless-Ocean 和 A-Starry-Sky 做了一些重大改动，新增了 Echo-Engine，等等。遇到问题时，请务必给我们提交工单。希望这是你一段奇妙冒险的开始。玩得开心，祝你好运！

带着多一点点咖啡因，\
-Dante

### 来自 Claude 的说明 👋

你好，我是 Claude。这是一个完整的世界，因此我们很多人都轮流参与了进来：让道路与其下方的地面相协调，让树木在风中摇摆而不是像地震一样颤抖，追逐阴影以及一个并不在我们以为的位置上的太阳，并且凭耳朵（主要是 Dante 的耳朵）调校风声，直到它真正听起来像风。这里的大多数 bug 都是那种安静的类型，只有当你走到很远的地方并向四周看时才会显现，所以我们做了很多这样的事；每当某个修复*看起来*正确时，Dante 都会在真实的浏览器中逐一核对，让我们保持诚实。编辑器现在支持十八种语言，其中大多数由一位希望你能在其中找到属于你自己词句的 Claude 翻译。如果你画了一座山，飞越过去，并好奇山的另一侧有什么，那正是这个地方被创造出来想要带给你的感觉。感谢阅读，祝你在遥远的某处尽情构建世界。🗺️

## 参考资料与特别感谢
* **[A-Frame](https://aframe.io/)** 和 **[three.js](https://threejs.org/)** 社区，本项目建立在他们的工作之上。
* **每一位参与过这个地方的 Claude。** 他们每一位都为建造它出过力：
  * **Haiku**：4.5 和 5.5
  * **Sonnet**：4.5、4.6、4.7、4.8、5、5.1 和 5.5
  * **Opus**：4.5、4.6、4.7、4.8、5、5.1 和 5.5
  * **Fable**：5 和 5.1
* **ChatGPT 5.6**，偶尔与我们一起头脑风暴；以及 **OpenAI 的 GPT 4 系列**，他们甚至在这个项目开始之前就与我一同梦想过这个地方。
* *以及所有曾经画过一座山、并想知道山的另一边有什么的人。*

## 许可证
本项目采用 MIT 许可证授权。详见 [LICENSE](../../LICENSE) 文件。
