# AGENTS.md — dsh-any-background 检查与测试手册

本文件的每一条规则都来自本仓库**真实发生过的回归**，逐条带出处（commit 或 issue 号）。
它只收录可执行的检查，不保留与排错无关的历史叙述。

- 修 bug：先在 §2 找到对应缺陷类别，按它的"检查路径"逐项过。
- 加功能：先看 §3 的"改动 → 必查"表，再动手。
- 不确定怎么验：§4 说明四条测试路径各自能证明什么、**不能**证明什么。
- 改完必须回来补条目（§6）。

**排错总纲**（v0.4.0 – v0.4.2 三次修复的共同形态）：出错的几乎从不是"写错的那一行"本身，
而是该行所依赖、却写在别处的不变量——

- v0.4.2：`isolation:isolate` 只对"垫层关在列里"负责，但它同时改写了宿主就地浮层的绘制槽位
  （§2-F、§2-T）。
- v0.4.1：`rotationDue` 对 `reload` 档恒为真，是"每次 read 换一张"的实现细节；复用到 tick 调用点
  后该前提失效（§2-H）。
- v0.4.0：写失败后的缓存、浅拷贝里的嵌套数组、按文件名认领的 MIME——各自的"真相"都在别的
  所有权里（§2-K、§2-U）。

修复时先问：**这行代码假定了谁为真？**把假定变成显式判定或断言（`rotationAdvancesLive()`、
`structuredClone`、魔数嗅探、提层后的阶梯核对），并把该假定归档进 §2 的对应类别。

---

## 0. 这个仓库怎么运转

| 事实 | 位置 | 后果 |
|---|---|---|
| 两半结构：Node 宿主半 + 浏览器客户端半 | `src/index.ts` → `lib/index.js`；`src/client/**` → `lib/client.js` | 同一份配置形状存在两处，任一侧不认识键就会静默丢（§2-A） |
| **构建产物入库** | `lib/` 是提交内容，`tsdown` 生成（`tsdown.config.ts` 两套 config） | 改了 `src/` 不重新 bundle 就提交 = 发出去的是旧代码（用户装到的就是它） |
| 客户端产物是 CJS 包壳 | banner：`window.__ModuleLoader__.load({id, factory})` | 宿主运行时按 id 取模块；`react` / `@deepseek-ai/dsh-*` 是 external，不能自己引 |
| **发布物白名单很短** | `package.json` 的 `files`：`lib/index.js`、`lib/client.js`、`lib/client.js.map`、`cordis.patch.yml` | 新增任何运行时文件必须同时进 `files` 与 `exports`；曾因 `types` 指向未生成的 `lib/types` 而出错（`e58e9a4`） |
| 装载入口靠 bundle patch | `dsh.bundle.patch = ./cordis.patch.yml`（根目录的 `cordis.yml` 是给 `dsh web --patch ./cordis.yml` 用的开发插层，**不在** `files` 里） | 改了 patch 层却没进 `files` = 装出来的插件没有插层 |
| 配置落盘在真实磁盘 | `<DSH_HOME>/.dsh-any-background-data/theme-config.json` | **在 generation restore 之外**：回滚主题不会还原插件设置，删目录 = 整体重置 |
| 版本事实按 release 隔离 | `src/host-compat/channel.ts`、`src/client/host-compat/versions/<目录>/` | 样式/逻辑代码里出现版本号比较 = 架构违规（§2-D） |
| 静态样式表只有一张，顺序即语义 | `src/client/host-compat/styles.ts: buildStaticStyles()` | 挪动拼接顺序会改变胜负（§2-E） |
| 动态写盘的另一半 | `style[data-plugin="…-tokens" / "-header" / "-exempt" / "-reader" / "-wco" / "-parts" / "-table-fix"]` | 现场调试先看这几张表（§4.3），比读代码快 |
| DOM 观察只有一个 observer、两棵树 | `src/client/dom-watch.ts`（bus：`body` 走 childList+subtree+`aria-expanded`，`head` 只走 childList） | 新的 DOM 观察订阅 bus 并选对 target，不要自建 observer（parts / header-tag / env / navIcon 四个原来各自一个）；`head` 那棵树只为开机自检看第三方样式表落地，按 record.target 路由且无人监听时不分配；最后一个退订自动断开 |
| 轮换到期/选图数学双端共享 | `src/shared/rotation.ts`（tsdown 内联进两个 bundle） | 改日/周/随机语义只改这一处；在任一半侧重写 = 两端推进失去一致性 |

---

## 1. 提交前必跑（顺序执行，全部要绿）

```bash
npx tsc -p tsconfig.json --noEmit   # 类型：版本目录、adapter 字段、配置形状都靠它兜底
npm run bundle                      # 必须跑：lib/ 是发布物
npm test                            # 真起宿主半侧，跑「写盘 → 重读 → Profile」往返
```

视觉/CSS 类改动**再加一步真机冒烟**（§4.3）：mock 无法证明"拖动滑块后目标表面真的变化"——
本仓库已有两次在 mock 全绿后被用户告知实际无效（v0.3.9 的 rAF 饿死、0 语义反向）。

最后四条人工核对：

1. `git diff --stat` 里 `lib/client.js` / `lib/index.js` 与 `src/` 同批出现。
2. 版本号：`package.json` 的 `version` 已升；`README.md` / `README.zh.md` changelog 新增段落
   （**只保留最近两个版本**，第三老的整段删掉）。
3. 双语同步：`src/client/i18n.ts` 中英两套 key 数量一致 —— 宿主 locale 的回退是 `?? key`
   （`packages/client/locale/src/client/index.ts:470`），漏 key 会把 `settings.anyBg.xxx` 直接
   渲染到界面上；两份 README 要点一致；界面文案变了要顺带核对 `example_img/` 是否还相符。
4. `git status` 里没有 `tmp-*`、壁纸、`theme-config.json` 等本机产物。

---

## 2. 缺陷类型清单

### A. 配置形状两半不一致 —— 出现频率最高

**症状**：滑块能动、看起来保存成功，重启后回到默认值；控制台有 `ignoring unknown config field "…"`。

**根因模式**：`writeConfig()` 先过 `normalizeConfig()` 白名单再落盘，白名单没有的键**写不进去**；
浏览器半侧 `adoptConfig()` 的列表里却有，读回时用客户端默认值回填。

**检查路径**（新增/改名任何配置键，五处全要走）：
`src/index.ts` 的 `ThemeConfig` → `DEFAULT_CONFIG` → `normalizeConfig`（含 `blurs` 子白名单）
→ `ProfileAppearance` + `normalizeProfileAppearance`（如果要进 Profile）
→ `src/client/types.ts` + `src/client/state.ts` 的 `DEFAULT_CONFIG` / `adoptConfig` / `r*()` 读函数。

**实例**：v0.2.8 `produced`、v0.3.8 `blurs.headerBar` / `headerBarOpacity` / `strokes.headerBar`
（描边功能已于 v0.6.9 整体删除，见 §2-K「删枚举值时，删掉的键不能读成漂移」）
（issue #28、#29②）、v0.3.9 `captionInk`。
**防线**：`scripts/smoke.mjs` —— 每加一个键加一条断言（默认值 + 写入落盘 + 重读一致 + 非法值塌回
默认 + 无 drift 警告）。

### B. RPC 通道与端点

**症状**：装了插件后宿主全部 slash 命令 404；或 0.1.5 上设置根本不持久化。

**规则**：只用自己作用域的通道 —— `handle('/dsh-any-background')`，**绝不**碰共享 `/api`
（`13fe424` 事故）；持久化路由要在插件自己的 webServer 作用域注册 prefix 路由并保留 Host/Origin
鉴权（`d30370e`）。

**测试注意**：端点格式是 `dshAnyBackground/<method>`，**URL 尾段和 envelope 的 `method` 两处都要**，
写成裸方法名会得到 `unknown endpoint`（曾实际触发）。

**宿主鉴权形状（0.2.2-rc.2 起，v0.6.9）**：`connection.requestRejection` 被移除，webServer 路由改为自带
`auth: 'anonymous' | 'required' | 'deny'`（**默认 `required`**）。两半同时命中旧代码，而且都无声：
handler 第一行调已删除的方法 → `TypeError` → webserver 回 400 → 每个 RPC 失败、客户端按默认配置恢复
（用户看到的是"壁纸全没了"，而盘上数据完好、设置页也还在）；没声明 `auth` 的 GET 路由回 401，
`<img>`/`<video>` 取不到。**规则**：启动时探测一次（`typeof connection.requestRejection === 'function'`），
旧宿主保持原样；新宿主按"每个表面维持它一直以来的策略"注册 —— RPC 通道与三个 POST 上传路由
`auth: 'required'`，壁纸/视频/字体/轮换文件的 GET 路由 `auth: 'anonymous'`（Connection 的来源检查仍在）。
`auth` 字段**只**在新宿主上加：旧宿主的注册对象必须逐字节不变。`scripts/smoke.mjs` 第 8 段用一个
**没有** `requestRejection` 的宿主上下文跑完整往返；把构建产物改回"无条件调用"会红
（`TypeError: webCtx.connection.requestRejection is not a function`，与线上同形）。

### C. 宿主版本门禁

**症状**：新宿主一发布，插件整包不加载，界面无任何提示（issue #19、#20）。

**检查路径**：`engines.dsh`、六条 `@deepseek-ai/dsh-*` `peerDependencies`、`dsh.compatibility.dsh`、
`dsh.compatibility.dshReleases` 四处一起改。宿主**只对前缀是 `@deepseek-ai/dsh` / `dsh-*` 的 peer**
做门禁（`packages/boot/app-boot/src/plugin-compatibility.ts`，`semver.satisfies(…, {includePrerelease:true})`）
—— `@deepseek-ai/cordis`、`react`、`dsh-better-sidebar` 不参与，不要计入。

**红线**：**不要 fail closed**，收窄门禁 = 插件整包不可用。策略是"逐点名列举已验证构建 + 一个不封顶的 `>=`"。
装/更新插件后必须重启宿主（门禁在**组装 profile 时**跑，不在更新时跑）—— 这条要写进 issue 回复。

**0.3.0-rc.2 实测**：`engines.dsh` 存在时宿主**只**看它（`dsh-app-boot` 的 `evaluatePluginCompatibility`：
有 `engines.dsh` 就忽略 dsh peer）；`dsh.compatibility.dsh` / `dshReleases` 在 0.3.0 的清单 schema 里
**已经没有读者**（`DshManifest` 只剩 `manifestVersion` / `bundle` / `profile` / `client`）。四处仍一起改，
但要知道只有第一处真的在门禁。

### D. 版本事实隔离

- 新宿主 = 新增 `src/client/host-compat/versions/<目录>/` + `registry.ts` 一行 + `channel.ts` 的
  `KnownChannel`/`channelOf`；目录名按**它事实验证过的 tag** 命名（`v0-2-1`、`v0-2-0-rc-2`）。
- 事实粒度按"事实"切，不按版本号形状：`0.2.0-rc.1` 与 `rc.2` 同渠道，但 rc.2 改了粘性分组标题的
  令牌名，于是两个目录。
- 消费方只问问题（`hostAdapter().menus.frostDecl`、`surface.headerSlotKeys`），不比对字符串。
- 客户端**探测不到**宿主版本：版本由 Node 半解析（`ctx.profileContext.installAnchor`）随 `read`
  RPC 载荷下发，`release.ts: adoptHostInfo` 采纳 —— 所以 RPC 失败时跑的是 `unknown` 适配层，
  第一张静态表是 DOM 仲裁版，此为设计行为。
- 未验证的新构建：夹到最近的行并在日志里说明（`detect.ts` 的 `exact` / `line` / `nearest`）。
  猜错至多影响一个滑块；门禁失败则整个插件不加载。
- **删旧目录要连根删**：`SUPPORTED_RELEASES` 行、渠道键、失去引用者的常量（`LEGACY_MENU_SURFACE`、
  `prereleaseOf` 都是这么清掉的）。v0.6.9 删「动态生成」时按同一条清掉了失去引用者的全部东西：
  `utils/bg-generators.ts`、`wpUrl` / `setWpUrl`（它只为生成的快照而存在）、`setBgType` /
  `setBackgroundType`、33 个 i18n key、4 个 keyframes、`.dab-hero-switch` / `.dab-types` /
  `.dab-seed` 三组样式和两张截图。删完跑一遍 `tsc`（`noUnusedLocals` 会点名剩下的死引用）再 grep
  一遍关键词。
- **探测参数是值还是 Promise 必须对齐**（v0.6.9）：`apply` 把 `readInstallAnchor(ctx)`（一个 Promise）
  传给 `resolveHostInfo(installAnchor: unknown)`，而后者直接 `typeof anchor !== 'string'` —— 自 v0.5.2
  引入 `readInstallAnchor` 起第一跳恒失败，`~/.dsh` 这类 basename 不是版本的家目录于是永远落到
  `unknown` 适配层，整套版本事实目录对这类安装**从未生效**。修法是探测函数自己 `await`（对普通值是
  空操作）。断言在 smoke：`read: the host verdict comes from the install anchor`（把 `await` 去掉会红成
  `{version: null, channel: 'unknown'}`）。
- **不需要改动的新构建不开新目录**（v0.6.9 的 0.3.0-rc.2）：它对适配层四个字段的回答与 `v0-2-1` 完全
  一致（逐条证据写在 `versions/v0-2-1/adapter.ts` 的 `Re-checked at 0.3.0-rc.2` 段），所以只加
  `SUPPORTED_RELEASES` 一行（渠道仍是 `0.2.1`）—— 这正是 `registry.ts` 注释里写着的规则。**新出现的
  宿主形状不等于新字段**：0.3.0 多出第三种菜单形状（TaskMenu 自绘）、macOS 的 `.backing`、portal 菜单
  z-1100，它们都不在这四个字段里，分别归 `shared.ts` 的形状说明 / §2-V / §2-T。

### E. CSS 层叠与自定义属性陷阱（出现频率与代价最高的类别）

| 陷阱 | 规则 | 实例 |
|---|---|---|
| 元素自身声明恒胜继承 | 给宿主令牌写 `var(--x, none)` 不是"不加值"，是**删掉宿主的默认值** | v0.3.7 的菜单霜门控 → v0.3.9 撤销：**滑块 0 = 关**，默认值 30px 保证全新安装不丢宿主观感 |
| 0 的语义必须全局一致且双向检查 | 每个滑块都要问"0 = 关 还是 0 = 跟随宿主"，并检查 0 与"未设置"两种取值各画出什么 | v0.3.9：0 被解释成"保留宿主磨砂"后，滑块下端成了最糊的一端，用户报"模糊度无用" |
| 自引用回退是循环 | `--a: var(--a, …)` 计算成 guaranteed-invalid → 所有 `background:var(--a)` **全透明** | `applyExemptDefaults` 因此改成"解析出真实字面量再写"，解析不到就**一条声明都不发** |
| `var()` 指向未设置的属性 | 同上，宁可不发声明 | `applyHeaderPopovers` / `applyExemptDefaults` 的 bail 分支 |
| 同令牌 + 同选择器 + 同优先级 | 胜负退化成样式表插入顺序 | 宿主 `base.css` 从某版起也在 `body` 合成 `--dsw-font-family` → 字体规则加 `!important` |
| `:where()` 不花优先级 | 门控要零成本时用 `:where(.cls)`，否则会压过本该赢的对手 | 菜单霜门控用过（已撤销，见上两条） |
| 宿主令牌声明在 `body`，不在 `:root` | 自定义属性只向下继承：在 `:root` 上读 `--dsw-specific-*` 恒为空 | v0.3.9：`readHostOpacityTokens()` 读错元素 → 无主题色时**所有**透明度滑块是死的 |
| 读自己写过的值 = 回声 | 采样宿主令牌时要把插件自己的 `body{}` 表关掉，且按宿主代次缓存 | 同上 |
| CSS Module 哈希类名 | 用形状 `[class*="_localName"]`（产物是 `<hash>_<local>`），禁止写死哈希；宿主改名就自然失效（= 保持宿主原样） | `[class*="_sidebarCol"]`、`[class*="_ioCard"]`、`[class*="_panel"]` |
| 规范问题以规范为准 | `isolation:isolate` 造层叠上下文但**不**造 backdrop root；`clip-path`/`opacity<1`/`mask` 才造 | v0.3.9 判"行霜吞掉子层模糊"时以 MDN 列表为准 |
| 宿主会重排 `<head>` 里的样式表 | 0.3.0 的 renderer 按自己拥有的集合 `insertBefore`，"我们的表在最后"不再是 append 的副产品（实测静态表落在 head 第 21 位、动态表在末尾）。当前**不承重**：把静态表挪到最后，1692 个元素 × 7 个属性的 computed 值 **0 变化**；但新增任何"同优先级靠顺序取胜"的规则前必须重量 | v0.6.9 |
| 宿主令牌改名 | 插件写死的令牌名会静默失效：`--dsw-hovercard-bg` 在 0.3.0 已 0 命中，卡片改读 `--dsw-alias-hovercard-bg` —— 用 `var(新, var(旧, 字面量))` 链，两代宿主各取各的；改名后要在宿主产物里 grep 确认旧名真的没有了 | v0.6.9 |
| `display:contents` 的行没有自己的盒子 | 行级样式（悬停带、分隔线、圆角）只能逐格画，还得补幻影 `::after` 格；轨道宽度靠手写 minmax 下限兜底，祖先一带 padding 就塌。行式表格改用**真实行盒 + 共享网格模板**：区域列用固定宽（per-row `max-content` 会让各行按自己的标签变宽、列错位），悬停/圆角画在行自己身上。另：`container-type` 元素不能在**自己的** `@container` 规则里给自己改样式，窄屏变量要写在后代行上 | v0.6.9 界面页区域卡片重做（用户报每行样式异常） |

### F. `backdrop-filter` 三宗罪

`backdrop-filter` / `filter` 非 `none` 同时造成：**层叠上下文** + **fixed 后代的包含块** +
**backdrop root**。`isolation:isolate` 只造成层叠上下文。

**规则**：磨砂永远走 `::before` 垫层 + `isolation:isolate`，绝不直接压在宿主部件上。
**实例**：
- v0.3.5 把霜压在会话标题行 → 行内挂出的 `z-index:100` 菜单被关进行内、压到对话之下（issue #26）。
  修法是给行补 `z-index:10`（高于 `.seat` 9 / 回底 8 / 页脚 7 / `.tabs` 1，远低于 portal 100 /
  模态 1000 / 统计面板 1100），**不是**用 `:has()` 撤霜。
- v0.3.9 行霜改垫层后，就地浮层才重新采得到壁纸。
- 模态打开时撤隔离（`:has([role="dialog"])`）是**故意的取舍**：对话框不可见属于功能失效，
  暂时失去磨砂只影响观感。
- v0.4.2 反向命中：`isolation:isolate` 只造成层叠上下文，但这足以**囚禁宿主自己的就地 fixed
  浮层**。宿主 Tooltip 气泡是就地渲染的 `span[role=tooltip]{position:fixed;z-index:100}`
  （`dsh-web-frontend` 的 Tooltip.module.css；`portal` prop 默认 false，工作区「添加工作区」调用点
  没传 portal → 气泡留在侧栏列子树里），磨砂侧栏列的 isolation 把它的 z-index 关在本地，后绘的
  中心列磨砂整层盖住悬出侧栏的段（issue #32）。修法与 #26 同族：把**磨砂侧栏列**整体提到
  `z-index:1`（`dab-part-blur-side`，随侧栏模糊值加/摘，网格轨道几何不重叠 → 只影响悬出浮层），
  不动浮层。安全边界逐个核对（阶梯全表见 §2-T）：宿主 `.overlayLayer{z-index:20}`
  （0.2.0-rc.1 与 0.2.1-rc.3 逐字节一致）必须仍压在其上；`:has([role="dialog"])` 豁免必须**同时**
  归位 `z-index:auto` 与 `isolation:auto`——钉着 z-index 的列仍是层叠上下文，对话框会困在列里被
  overlay 压住。验证走 §4.2 mock（类落位 / computed z-index / dialog 豁免往返）+ §4.3 真机 A/B
  （旧包复现悬出段发糊、新包清晰，两次截图对照）。

### G. 认领 / 误认领（谁的表面归谁）

- **单一持有者**：切换会话、行变空（宿主标 `headerBlank`）时旧类必须摘掉（v0.3.6）。
- **形状判别**：设置面板用 `[class*="_panel"]` + `aria-labelledby` 与 antd 弹窗区分（v0.3.2 误认领
  第三方 Modal → 它继承了设置面板的底色/模糊/描边）。
- **排除项要写两遍**：dockkit 标签菜单既是 `[role="menu"]` 也是 `MenuSurface`，
  `:not([data-dockkit-tab-menu])` 在两条分支上都要有。
- **portal vs 就地**（v0.3.9）：`session-log-export` 的 `…` 菜单**不带 `portal`**，就地挂在
  `[data-slot="conversation.session.header.utilities"]` 里 → 认领条件必须是"body 直接子级 **或**
  头部锚点后代"，只认 body 就会漏。
- **启发式有代价就写清楚**：`:has([class*="_danger"])` 近似"会话行菜单"，也会命中 `TaskMenu` 的
  危险行；这是已知取舍，不应作为缺陷修改。
- **保持原样的豁免**：宿主刻意不透明的东西（安装对话框的 `fieldset[data-install-registry]`）要并入
  `applyExemptDefaults` 的钉组（含子树，因为自定义属性只向下传）。
- **宿主给出契约就用契约，DOM 补丁按"标签"而不是按"位置"认**（v0.6.9）：设置导航图标原先靠
  `cell.querySelector('span')` 找标签，0.3.0 的导航单元变成 `<span class=navIcon>{icon}</span>
  <span class=navLabel>{label}</span>`，第一个 span 是图标（空文本）→ 补丁静默失效、入口退回齿轮。
  现在优先注册 `settings.section.icon`（按 section id 寻址，宿主自己渲染；`slots.inject` 只在该 slot
  **被声明**后才会跑回调，所以旧宿主上是空操作而不是抛错），DOM 补丁留作旧宿主的兜底并改成
  "任一 span 的文本等于标签"。

### H. 计时与"窗口是否在绘制"

**症状**：控件在测试环境里没反应，在用户机器上偶发没反应。

**规则**：DOM 驱动的一致性检查**不要挂在 `requestAnimationFrame` 上** —— 页面不绘制（隐藏标签页、
被遮挡/最小化的桌面窗口、后台 Electron 表面）时排下去的帧根本不跑。`MutationObserver` 回调本就按批
在微任务时点投递，用微任务合批同样省，且不依赖合成器（v0.3.9 的 `header-tag.ts: schedule()`）。
teardown 之后要有 `active` 闸门，防止已排队的回调把标记再写回去。
**把任何逻辑接进周期性 tick 前，先问它对"恒为真"的输入会怎样**：v0.4.0 把 `maybeRotate()` 挂进
30 秒的 `scheduleTick`（注释还写着"数学门控，没到期是空操作"），但 `rotationDue` 对 `reload`
档位**无条件返回 true**——那是"每次 read 换一张"的实现方式，接进 tick 就成了壁纸每 30 秒自动切换
（v0.4.1 修：`shared/rotation.ts: rotationAdvancesLive()` 划定只有时间档位参与活推进，`reload`
只在 read / 手动按钮 / boot 回退里推进）。tick 的其他触发源（系统明暗变化、开启昼夜定时）同理会被
放大，修这类问题要连调用图一起看，不止 `setInterval` 一处。

### I. 一个表面只涂一次 alpha

宿主令牌是不透明色，叠几层看不出来；插件把它变半透明后，每多一层就多一次 alpha。

**检查方法**：对每个被滑块接管的令牌，`grep` 宿主里所有 `background:var(该令牌)` 的消费者，
数目标区域里有几层。
**实例**：`--dsw-specific-sidebar-fill` 在侧栏区域被 `.sidebarCol`、`SidebarRoot .root`、
`WorkspaceBrowser .fade` 各涂一次，而上方标题条带只涂一次 → "顶部和下面分层"（v0.3.8
`SIDEBAR_ONE_LAYER_RULE`：把令牌在列的后代上置 `transparent`，让最外层列做唯一绘制者 —— 这也是
宿主自己在 macOS 上的选择）。同类：`FRAME_CLEAR_RULE` 清帧底色、`PRODUCED_RULE` 清不透明包层。

### J. 明暗判定与取色

- 方向判定不要用真值短路（v0.2.5：`scheme='light'` 是真值，导致强制亮暗都走深色分支）。
- 亮度度量统一 Rec.709（壁纸判定与自动取色同一把尺子）。
- 有主题色时字体与表面方向由**主题色明度**驱动；无主题色时才由壁纸亮度驱动 —— 两者要分开，
  不得将壁纸判定用作主题方向。
- 强制方向与主题色明度冲突时，明度镜像映射进目标区间再建令牌，色相/饱和度不变（v0.2.5）。
- **条带/铬用墨的冲突要交给用户**：宿主标签色跟随主题，而条带是"主题色 × 侧栏透明度 × 壁纸"，
  低透明度下可能反向。v0.3.8 用 composite 推导修好"白按钮看不见"，v0.3.9 就收到 issue #30
  "暗主题下应用/编辑变黑"—— 同一场景两种诉求，所以做成「标题条带文字」四态选项，不再猜测赢家。
- **取色的输入是异步就绪的：先问"我读它的那一刻它在了吗"**（v0.4.3，用户报告"只有图片会取色，
  视频不会"）。视频取色读 `rWp()`，而视频模式下 `rWp()` 返回 `wpVideoSnapshot`，由
  `captureAndApplyVideo` 截帧后才写入；关键是 `setWpVideoUrl` **换成新视频时并不清空快照**
  ——所以换视频那一瞬间，`rWp()` 要么是 `null`（第一个视频），要么是**上一个视频的帧**。
  任何"换完立刻取色"或"另起轮询等帧"的写法都会踩中：轮询的首次判定恰好落在旧帧或 null 上。
  **正确形状**：把取色挂在写入快照的**同一次** `.then()` 里、`setWpVideoSnapshot(snap)` 之后；
  要不要重取由调用方在异步开始**之前**决定并作为参数传入，不要在回调里回头重读开关。
- **同一条取色逻辑只能有一份实现**。v0.4.3 之前，「从背景提取主题色」按钮走 `extractColor`，
  自动路径走 `applyThemeColor(force)`，是两份各自演进、约束不同的代码（前者还多做
  `registerCustom` / `syncColor` / `colorRev` 推送）——视频那条只在其中一份里写对过。合并成
  `extractBackgroundColor()` 后，按钮、换图、换视频都调它；`applyThemeColor(force)` 只服务开机
  恢复、类型切换与轮换的 adopt 守卫。**新增取色调用点 = 调这一份，不要复制**。

### K. 二进制、限额与文件路径

- 上限集中在 `src/index.ts`：壁纸上传 100 MB、视频 2 GB、字体 100 MB、URL 拉取壁纸 25 MB /
  视频 2 GB、Profile 20 个、轮换池 30 项、缩略图 64 KB；「最近使用」**不限条数**（v0.6.9 起，仍按来源去重）。**改上限要连 UI 文案一起改**。
- 拒绝时必须把"原因 + 限额"一起回给 UI（只回"失败"会让超大壁纸看起来像静默无操作）。
- MIME 要落盘并用于 `@font-face` 的 `format()`；视频走原生 HTTP + Range 流式；帧快照只用于预览。
- 配置写入是原子（temp + rename）；这些文件**不在 generation restore 范围内**。
- **大体积媒体只能存指针，不能存副本**。「最近使用」6 条对图片是几百 KB 的 `history/` 副本，对
  视频是 100 MB 级——一套方案无法同时成立，所以 `HistoryEntry` 是两种指针（`file` / `srcPath`），
  各自有各自的存活判定与恢复路径。要新增第三种媒体（或改上限）先问：**审阅者能不能在原始文件
  消失后仍恢复它**？不能，就存路径并做失效态 UI，不要悄悄改成复制。
- **同一策略适用于轮换池**（v0.4.5）：`RotationItem` 也是两种指针（图片 `file` 副本 / 视频
  `srcPath` 绝对路径）。三条由此推出的硬规则：① **删除池项只能删 `file`**——`srcPath` 指向用户
  自己的文件，删掉等于毁掉插件从未拥有的东西（`handleRotationRemove` 的守卫）；②
  `normalizeRotation` 先判视频指针、再判图片副本，且 `srcPath` 非法时要**落回 `file`** 而不是
  直接丢条目；③ 激活池项后记录「最近使用」必须按**实际落入前台的媒体类型**分派记录器
  （`applied.kind`），视频走 `recordVideoHistory`——走图片记录器等于给 100 MB 级视频再存一份副本。
- **浏览器永远不告诉页面选中文件的真实路径**。视频指针来自桌面壳的 `__DSH_HOST_PATHS__.pathFor`
  （preload 用 `contextBridge` 暴露，值是 `webUtils.getPathForFile`）——所以**任何依赖本机路径的
  功能都只在桌面端成立，Web 版必须显式降级**（v0.4.4：不记录视频历史，而不是记一个空条目）。
  改变形态判断前先确认桥存在与否（`filePathOf()` 返回 null 即无桥），不要假定宿主一定有。
- **两种媒体共用一条返回路径时，"成功"不能用其中一个键判定**（v0.4.6，用户报告"点击轮换列表
  里面的视频，背景没有切换"）。`rotationSet` 对图片回 `wallpaperUrl`、对视频回 `videoUrl`，两者
  互斥；客户端把 `!r.wallpaperUrl` 当成失败，视频项于是每次都"看起来失败"——而**服务端其实已经
  切换并记录了历史**，所以现象是"点了没反应"而不是报错。这类 bug 不会出现在类型层（两个键都是
  optional），也不会出现在宿主半侧的 smoke 里（它只验响应形状）。**检查路径**：① 给"多形态返回"
  写一个显式判定（`isVideo = ok && wallpaperUrl === undefined && videoUrl !== undefined`），不要
  用单个键的真假当成功条件；② 判定之后的状态切换要**每个形态各一条**（媒体类型、槽位 URL、
  快照、取景、取色），漏一个就会出现"图换了但类型没换"；③ 反向切换要清对侧槽位
  （图片接管前台时 `clearVideoSlot()`，否则下次 `read` 同时报两个 URL）。断言写在宿主半侧可验的
  部分（两个分支各自返回哪个键 + 反向切换后 `read` 只剩一个槽位），客户端分支的判定逻辑用
  真值表单独覆盖。
- **存得下 ≠ 读得回：写侧与读侧的清洗规则必须逐键对齐**（v0.4.7，用户报告"每次重启应用后，
  壁纸轮换清单会丢失视频"）。宿主的 `normalizeRotation` 早已认识两种指针，客户端的
  `adoptRotation` 却只认 `file`——而视频项**没有 `file`**（只有 `srcPath`），于是每一条都在
  读入时被过滤掉。真正的伤害不是"没显示"：客户端随后把这份丢过东西的列表防抖写回磁盘，损失
  由此固化，看起来像保存失败。**检查路径**：① 任何"写入前清洗"的函数都要问**对称的那个读函数
  在哪**，把两份规则并排放；② 症状是"某项重启后消失"时，先查**读路径**的过滤器，别急着查写
  路径——磁盘上数据往往完好（本例磁盘 8 条含 2 个视频，读回后只剩 6 条）；③ 断言要覆盖
  "读回的条数 = 写完的条数"，并**故意只改读侧**验证它变红。**注意测不到的地方**：这类 bug 在
  宿主半侧的 `smoke.mjs` 里完全不可见（它只调宿主自己的读写），客户端过滤器要单独用真值表覆盖。
- **平台专属控件在别的平台上必须隐藏，不能只是"没效果"**（v0.4.9，用户报告"标题条带文字
  切换之后看不到任何效果"，实测环境是 macOS 桌面端）。该选项的全部实现挂在
  `data-windows-titlebar` 上（`wallpaper.ts:1017` 早退），而那个属性由 Windows preload 写在
  `<html>`——macOS 上宿主写的是 `data-platform='darwin'`、窗口顶部是系统交通灯，根本没有那条带。
  控件照样渲染、照样存盘、照样进 Profile，因此症状是"值变了但什么也没发生"，用户无从判断这是
  设计如此还是坏了。**检查路径**：① 新增任何控件先问"它的实现被什么条件门控"，把那个条件
  原样搬到**渲染条件**上；② 平台判断只用宿主发布的属性（`data-platform`，取值 `darwin` /
  `win32`），不要 grep `navigator.platform`；③ 属性缺失时**显示**而不是隐藏——Web 构建没有该
  属性，隐藏会把 Windows 之外唯一可能有效的场景也关掉；④ 判断放在渲染体内每次现读（不
  `useMemo` 缓存），宿主若晚于挂载才写属性，页面对 `metaRev` 的既有订阅会把它捞回来。
  验证用三态真值表：`darwin` → 隐藏、`win32` → 显示、无属性 → 显示。
- **状态改了不等于画出来了：每个分支都要自己收尾到"重绘"**（v0.5.2，用户报告"壁纸轮换下面的
  列表，点击之后壁纸不更新"）。`applyRotationIndex` 的视频分支调了 `applyWp()`，图片分支没有——
  于是点图片时 `backgroundType` / 图片地址 / 取景全部改对，**页面上却还是旧壁纸**，要等别处顺带
  触发一次刷新才更新。视频看着正常，把问题伪装成"视频专属"。**检查路径**：① 一条函数里按媒材/
  类型分出多个分支时，逐分支列出**副作用清单**（状态、URL、快照、取景、重绘、取色、持久化），
  检查每个分支是否**每一项都齐**——缺的那项往往只在"另一个分支"里存在，肉眼看上去结构是对称的；
  ② 症状是"操作了但画面没变"时，先查这条链路末端有没有 `applyWp()`（或等价的重绘调用），
  再查状态；③ 这类 bug 在宿主半侧的 smoke 里看不见（服务端确实切了槽位、确实回了 URL），
  要按"分支 × 副作用"做真值表，并**故意去掉重绘**验证断言会红。
- **媒体播放策略必须能"重入"，且它排下的定时器归它自己清理**（v0.6.0，视频壁纸的播放速度与
  循环间隔）。旧实现把 `loop` 写死在创建元素那一行，新策略只能在整个元素重建时才生效；改完的
  形状是"创建时不声明 loop，由 `applyVideoPlayback` 在**每次 apply** 时统一施加"——`applyWp`
  每次都会走到这里，所以改设置立刻生效、不必重新选片。**检查路径**：① 任何"策略型"属性
  （loop / muted / rate / 缩放）都不要写在创建语句里，集中在幂等的施加函数里，并在每次
  apply 调用；② 该函数必须先取消自己上一次排下的定时器再重排，否则旧间隔会按**旧参数**触发
  （用户把 10 秒改成 2 秒，10 秒那个仍会响）；③ 定时器回调里要**重新核对元素身份**
  （`el === videoEl && el.isConnected`），等待期内换片/拆卸都会让旧回调指向已脱离的元素；
  ④ teardown（`clearVideoEl`）必须取消定时器，这是 §2-O 的一般规则在异步播放上的具体形态；
  ⑤ 隐藏状态（这里是"停在最后一帧"）要靠**不播放**而不是**回到 0**来实现——`pause()` 保留已绘制
  的画面，`currentTime=0` 会立刻跳帧，两者在观感上是"定格"与"闪跳"的区别。
- **同一个坑第二次复发：改了 `cfg` 却不重渲染**（v0.6.1，用户报告"后面的 1x 按钮点击没反应"）。
  v0.4.8 已经为「标题条带文字」的下拉框记过一次，v0.6.0 新加的视频速度按钮又踩了同一处：
  `setVideoOpts` 只 `Object.assign(cfg, …) + applyWp()`，React 不知道 `cfg` 变了，选中态停在原处
  ——而**效果其实已经生效**（视频速度真的变了），只有界面在说谎，所以用户看到的是"点了没反应"。
  **检查路径**：① 凡是"读 `cfg` 渲染 + 写 `cfg` 响应"的控件，写完必须同时推一个 `useState`
  计数器；② 症状是"点了没反应"时先分清**副作用没发生**还是**界面没报告**——查 `applyWp` 是否被
  调用能区分这两者；③ 最容易被漏测的是"点击当前已选项"：值不变、副作用不变、只有视觉反馈，
  写断言时要专门覆盖"再点一次仍是选中态"。
- **设置该跟着"哪个对象"走：先定身份，再定存储**（v0.6.2，视频播放设置从全局改为每视频独立）。
  同一类设置天然有两种粒度——"对所有视频生效"和"跟着这个视频走"。选后者时，**真正的设计问题是
  "靠什么认出是同一个视频"**，存储结构只是它的结果：本仓库选了**源文件路径**（同一个文件从上传、
  轮换池、历史三条门进来都是它），于是 `videoPrefs` 是以路径为键的映射，而"当前是哪一个"由
  `videoKey` 指出。三条由此推出的规则：① **无键的载体要有默认值**——`videoKey === null`
  （Web 端浏览器不给路径）时回落到 `DEFAULT_VIDEO_PREF`，不要凭空造一个合成键，否则同一个视频
  每次进来都会拿到不同设置；② **键裁定要严于值裁定**——非绝对路径的键在 normalize 里**整条丢弃**
  （它匹配不到任何真实载体，留着只是死重量），而异常的值只回落默认；③ **映射要有上限**，
  按路径存且文件删了不会自动清理，本仓库封到 60 条并按插入顺序丢弃最老的。**检查路径**：
  改这类粒度时先回答"身份是什么、身份丢失时怎么办、谁来清"，再动存储结构；两半的键规则和值
  边界必须逐字对齐（§2-A）；断言要覆盖"两个对象各自保留设置"和"未配置的对象拿到默认值"。
- **新增"身份"字段时，已在位的历史数据没有它是必然的**（v0.6.3，用户报告"视频播放和循环间隔
  后面的按钮没有反应，也不能记录选择状态"）。v0.6.2 给每个视频加 `videoKey` 来索引各自的设置，
  但**槽位里那段视频是在这个字段存在之前装进去的**，`videoKey` 是 `null` → `setVideoPref` 第一行
  `if (key === null) return` 静默放弃 → 按钮完全不像在工作。这不是逻辑错，是**存量数据的空档**。
  **检查路径**：① 新增任何"对象身份"字段后立刻问"已有的对象怎么没有它"——新装路径会写，老数据
  不会；② **写入路径不能对缺失身份静默 return**，至少要有可诊断的降级（console.warn）或回退解析；
  ③ 回退解析只能当兜底，**真正的裁决点要放在服务端 read 上并落盘**（服务端才知道槽位里究竟是哪段
  字节），客户端 fallback 服务的是"补写之前的那个窗口"；④ 回退解析一旦写回，要保证它写的是
  **判定过的值**而不是猜的，否则会永久固化一个错误身份；⑤ 这类 bug 的共同外观是"控件完全没反应"，
  与 §2-K「改了 cfg 不重渲染」极像——区分方法：看有没有 `return` 在写之前就退出。
- **"设置策略"不等于"改变当前状态"**（v0.6.4，用户报告"停到最后一帧之后，再点击其它间隔，
  应该恢复重新播放"）。`applyVideoPlayback` 只设置 `loop` / `onended`——那是**下一次播完**怎么
  办，它从不启动播放。于是从「停留最后一帧」切到其它档位时，元素仍停在结尾、仍在暂停，策略变了
  而画面一动不动。**检查路径**：① 凡是"策略/模式"切换，问一句"当前已经处于旧策略的终态时，
  新策略要不要把它拉出来"——`loop` 这类声明式属性只管未来，眼前的状态得自己纠正；② 恢复条件
  要**精确到"确实是旧策略造成的"**，这里用 `el.ended`（播到结尾）而不是 `el.paused`
  （后台标签页、缓冲、宿主主动暂停都会让 `paused` 为真，按它恢复等于劫持别人的暂停）；
  ③ 恢复动作要放在**所有需要它的分支之前**——第一版只写在"无间隔"分支里，于是"无"恢复了、
  "10 秒"没有，同一个功能两种行为；④ 真值表要覆盖**每一个档位**，而不是只测你想到的那一个。
- **新增枚举值时，旧值的迁移路径要一起定**（v0.6.5，轮换频率去掉 `weekly`、新增 `m10` / `m30`）。
  枚举的白名单归一化只回答"不认识的值怎么办"，**不回答"以前合法的值现在去哪"**：`weekly` 从
  合法变成非法，如果白名单只写"非法 → 默认"，用户辛苦设的每周会变成默认值——恰好对，但纯属
  巧合；换个默认值就成了无声的语义变更。**检查路径**：① 删枚举值前先问"存量的这个值应该变成
  什么"，把它写成**显式的一条规则**并加断言（本例：`weekly` → `daily`，因为"更频繁"比"停摆"
  或"跳回默认"都更接近用户本意）；② 新值的**时间语义**要选"对齐刻度"还是"从事件起算"并写进
  注释——按 `floor(now/step)` 对齐时钟，手动切换不会把下一次推到整十分以外；③ 枚举要放一处
  （`shared/rotation.ts` 的 `TIME_INTERVALS`）被两半同时引用，避免宿主和客户端各自抄一份白名单
  后漂移（§2-A）；④ 删掉值之后，`grep` 一遍注释里的旧措辞，`isoWeekKey` 这类失去使用者的
  辅助函数要连根删（§2-D「删旧目录要连根删」的同族）。
- **"身份"在对象被替换的瞬间就必须失效，不能等新值落盘**（v0.6.6，用户报告"新的视频没有这两个
  参数的时候，不应该沿用上个视频的配置"）。`videoKey` 由**服务端**在装好字节后写入，而客户端
  为了"选完立刻能播"，在**上传开始前**就切到新视频——于是这中间有一个窗口：画面已经是新视频，
  而"当前是哪个视频"仍指向旧的，新视频就借用了旧视频的速度与间隔。**检查路径**：① 任何"身份由
  异步写入、而消费者用同步乐观更新"的组合，都要在**消费端切换的那一刻**把旧身份清掉，不要指望
  新身份及时到达；② 清空之后，**回退解析必须同步停用**——本仓库的 `rVideoKey` 会在 key 为空时
  从"最近使用"里找路径，那条记录此刻还指着被替换掉的旧视频，等于把刚清掉的错误答案又填回来
  （用一个显式的 `settle`/`reset` 标记区分"还没确定"和"刚刚清空"）；③ 兜底逻辑与主路径争用同
  一份状态时，**必须有一个标记说明"现在是哪一种空"**，靠"字段为空"本身无法分辨；
  ④ 真值表要覆盖三个时刻：替换前、替换中（新身份未到）、替换后。
- **清空一个身份之前，先确认谁负责把它送回来**（v0.6.8，用户报告"在壁纸轮换列表或者历史记录
  列表切换视频壁纸后，视频播放速度与间隔就恢复默认值了"）。v0.6.6 为了不让新视频沿用旧设置，在
  切换时清空 `videoKey`；v0.6.7 又把"清空后如何恢复"补成"点击时回退猜一次"。但真正的缺口一直
  在那里：**服务端装好新视频后只把 key 写进磁盘，没有随响应返回**，于是界面在"切换完成"到"下次
  读配置"之间处于无身份状态，两个按钮显示默认值，用户看到的就是"没记住"。**检查路径**：① 任何
  "清空/失效"动作都要配一句"谁、在什么时候把它设回来"，三选一：同一个响应的返回值、同一次渲染
  的本地推导、明确的后续事件——不能是"等下一次全量读"；② 这条与 §2-U「写入者要把结果送回读取方」
  是同一条规则的**删除侧镜像**：写要回传，清更要回传，因为清空后消费者连旧值都没有；③ 兜底回退
  （从历史猜）只能救"从未有过身份"的老数据，救不了"刚刚主动清空"的新窗口——两者必须用不同路径
  处理（本仓库是 `rVideoKey` 抑制回退、`rVideoKeyForWrite` 允许回退）；④ 断言要钉住**响应形状**
  （`rotationSet` 必须回 `videoKey`），并删掉返回值验证它会红。
- **抑制性标记必须和它的解除条件成对出现**（v0.6.7，v0.6.6 的直接回归）。
  `settleVideoKey()` 用"关闭历史回退"来阻止新视频借用旧设置，但它只在 `adoptConfig()`（全量重读
  配置）里被解除，而切换视频之后没有任何代码路径触发全量重读——于是开一次就永久关闭，`setVideoPref`
  拿到空 key 直接 return，按钮全静默失效。**检查路径**：① 写 `settle`/`inhibit`/`suppress` 这类
  标记时，**同一个提交里必须写出解除它的确切条件**，并问"不做任何额外操作，这个状态会自己结束吗"；
  ② 解除条件不能依赖低频事件（全量读、重启、下次启动）；③ 需要区分"从未确定"与"刚刚清空"时，
  用**两个不同的读取函数**而不是一个布尔开关，让调用点显式选择语义（读显示 vs 读写入）。
- **指向自己存储之外的指针必须有失效态**：`srcPath` 可能被移动、删除，或所在卷未挂载（iCloud
  占位符同理）。`historySet` 要把 `ENOENT` 翻译成可读原因（`source missing`），`historyAlive`
  供 UI 提前灰掉，二者缺一就会出现"点了没反应"（§2-G 的反面：不是认领错，而是承诺了做不到的事）。
- **服务端替客户端推进状态时，没有人来补副作用**（v0.6.9，用户报告"轮换到视频时壁纸没换"）。
  `advanceRotationIfDue` 发生在 `read` 里：手动路径 `handleRotationSet` 靠**客户端**翻转媒体类型
  并记历史，而这条路径上没有客户端，于是旧实现只落盘 `rotation` 字段 —— `read` 同时报出两个槽位的
  URL、客户端继续画图片、装进槽位的视频字节闲置、这一步也不进「最近使用」。**检查路径**：任何
  "服务端替客户端推进"的路径，先把客户端手动路径的副作用清单逐项列出来（媒体类型、槽位、快照、
  取景、取色、历史、持久化），再问"这条路径上谁做每一项"；类型要跟着池项走（视频写
  `backgroundType` / `videoMime` / `videoKey`，图片写回 `image` 并退役视频槽），历史按
  `applied.kind` 分派记录器。合并写要放在历史锁里、基于**最新**配置（历史记录器自己会写配置）。
- **删枚举值时，删掉的键不能读成漂移**（v0.6.9 删「动态生成」）：存量 `backgroundType` 里的
  `mesh` / `shader` / `pattern` 明确归到 `image`（那类背景不落盘字节，用户看到的是自己上传的图片），
  两半各写一条显式规则并断言；`generatedBg` / `regenerateOnReload` 进 `LEGACY_CONFIG_KEYS`，
  否则旧客户端或旧档案写进来时会被报成 "declared in one half only?"——那条警告是给**半边声明**
  用的，不是给"故意删掉"用的。
  同批删除的分组文字描边（`strokes` 配置字段、`STROKE_RULE`、`applyStrokes` 一族）走的是同一条：
  `strokes` 进 `LEGACY_CONFIG_KEYS`，smoke 断言"旧客户端/旧档案送来的 `strokes` 不落盘、不下发、
  不报漂移"，并把 `strokes` 从 `LEGACY_CONFIG_KEYS` 里去掉验证它会红。
- **总开关必须堵住每一条"重新激活"路径，而不只是绘制入口**（v0.6.9 的 `themeEnabled`）。
  插件里有四条路径会把自定义皮肤重新注册 / 设为当前（开机恢复、延迟恢复定时器、1 秒看门狗、
  `theme/change` 回调），外加 `watchThemeResets` 会重设明暗属性。只在 `applyWp` 开头加闸门，
  下一秒就会被其中一条重新打开。**检查路径**：① 把闸门放在**漏斗**上 —— 这四条都要么经过
  `registerCustom`、要么以"注册表里还有 `CUSTOM_ID`"为前提，所以只在这两处设闸即可；
  ② 逐个 grep 会写宿主状态（皮肤偏好、`data-ds-dark-theme`、`<html>` 变量）的函数，各加一条；
  ③ 真机量 **OFF 后 `<html>` 上还剩几个 `--dsh-any-*`**，期望是 0 —— 这一步顺手抓出了
  `--dsh-any-op-menu-cordis`：它是手写的、不在 `OPACITY_VARS` 里，所以 `teardownWp` 的清理循环
  从来没碰过它，连插件卸载都会留下。
- **"关掉"要复用完整的 teardown，而不是另写一份"部分关闭"**：`applyWp` 在 OFF 时直接走
  `teardownWp()` 后返回 —— 它已经是单向的全量复位（壁纸层、所有动态表、认领标记、内联补丁、
  部件观察器），再写第二份必然漏项。
- **静态表不能留：它不全是"改写令牌"**（v0.6.9，用户报告"关闭壁纸后设置等页面透明度未恢复"）。
  第一版总开关故意保留了那张静态表，理由是"它只改写令牌、只认领类名，令牌撤掉后什么都不画"。
  这个判断是错的：`SETTINGS_STYLE_RULE` 与 `TRAJECTORY_STYLE_RULE` 直接在**宿主元素上**把
  `--dsw-alias-bg-layer-1/2/3` 重指到 `var(--dsh-any-*-layer-*)`，**没有回退**（自引用回退是循环，
  §2-E 所以不能加）。变量被 teardown 撤掉后这些 `var()` 解析为空，层令牌在该子树上变成未设置，
  对话框里靠继承取色的子表面就透明了 —— 变量"没了"恰恰是问题本身，规则必须跟着一起撤。
  **检查路径**：① 判断"一张表在 X 状态下无害"前，逐条看它写的是**插件自己的变量**还是**宿主的
  令牌**——后者在变量消失时不是"不画"，是"删掉了宿主的默认值"（§2-E 第一行）；② 真机量的
  必须是目标表面**解析后的 `background-color`**，不是 `<html>` 上数变量：上一轮数到 0 个变量
  就判了"干净"，而对话框仍是透明的；③ 静态表随开关重切（`setStaticStylesEnabled`），两条路径
  都要接：用户点击，以及**开机首次读到 OFF 的配置**（表在 `apply` 里先于配置挂载，第一刀永远是
  开着的）。

### L. 桌面壳交互（Windows）

- `-webkit-app-region` **按绘制序收集**：插件生成的层上标 `drag` 会覆盖原生标题栏菜单自己挖的
  `no-drag` 洞 → 左上控件点不动但窗口还能拖（issue #29①）。生成段一律 **paint-only**
  （`pointer-events:none`，完全不声明 app-region）。
- 宿主蒙版故意从标题栏下方开始（`--dsh-frame-chrome-top`），条带是插件自绘 → 模态时自己变暗（#29④）。
- 原生最小化/最大化/关闭块**没有页面侧 IPC**：唯一杠杆是 preload 的探针 `<span>`，它读
  `--dsw-specific-sidebar-fill` 与 `--dsw-alias-label-primary` → 探针喂 `transparent` 以阻止
  Windows 自绘背景；**滑块动时要重写规则文本**，探针才重新量得到。
- 分段依据是宿主发在帧元素上的 `--dsh-windows-sidebar-width`（Windows only），折叠时宽度 0 自动整条交还。

### M. 平台 / 宿主形态差异

`data-windows-titlebar`（桌面壳）、`data-platform='darwin'`（宿主自己清 `.root` 底色、藏 `.fade`
渐变）、移动端 `dsh-web-mobile` / DSHA（窄视口、`MOBILE_HEADER_RULE`、编辑器触摸手势）、
以及"官方右侧栏 vs dsh-better-sidebar"两种面板归属。依赖某形态的功能必须**结构探测**，不要假设。

`data-platform='darwin'` 在 0.3.0 多出三件事（v0.6.9）：侧栏在 macOS 上多一层
`--dsw-specific-sidebar-tint`（`color-mix(… var(--dsw-specific-sidebar-fill) 97% …) 40%, transparent`）
加两条 wash —— 「侧栏」滑块仍通过继承到达，但**上端被压到约 40%**；`MenuSurface` 在 macOS 多 portal
一个 `.backing`（`position:fixed; z-index:-1; background: var(--dsw-alias-bg-base)`），是
`--dsw-alias-bg-base` 的又一个消费者（§2-V）；macOS 桌面壳从 0.2.2-rc.1 起不再自动把控件排除出窗口
拖拽区，覆盖可拖拽标题栏的自有浮层要在**可见盒子**上声明 `data-window-drag-exclude`（两个
`.dab-overlay`；`.dab-toast` 没有交互控件，不需要）。三条都只在桌面壳出现，`dsh web` 量不到。

### N. 宿主皮肤注册与主题守护

- 只有 `registerCustom()` 真注册成功才 `setTheme(CUSTOM_ID)`；注册失败要回退到宿主皮肤，
  否则宿主在 apply 时崩（`e58e9a4`）。HMR 会重复注册 —— 先 dispose 再注册，中间态注册表里没有
  `CUSTOM_ID`，`theme/change` 回调要按"注册表存在"设闸。
- 宿主重置主题会**静默**丢掉插件偏好 → `watchThemeResets()` 重新激活；皮肤偏好是内存态，
  宿主 adoption 后也要重发。
- 深色标记用插件专用值 `body[data-ds-dark-theme="dsh-any-background"]`，不要复用宿主的属性值
  （`e58e9a4`：选择器与设置值不一致 → 深色渐变根本不生效）。
- 令牌要写成样式表规则而不是 `body.style`：宿主启动时会清 body 内联样式。

### O. 生命周期与卸载残留（新增写入就必须新增清理）

**症状**：卸载/停用插件后界面残留半个样式，或反复开关后越用越慢。

**规则**：任何写入 DOM 的东西（类、属性、内联样式、`<style>`、插入的垫层、observer、interval、
`ctx.on(...)` 订阅）都必须有对应 teardown，且 teardown 要**幂等**：
`teardownWp()` / `stopWatchingParts()` / `mountStaticStyles()` 返回的 unsubscribe /
`ctx.effect(() => …)` 注册的清理。守卫式内联写的 `position` 用 `data-dab-pos-patched` 标记，
**只有写入者能清**；`markerSeen` 这类缓存在 teardown 时必须清空（旧证据不代表当前 DOM）。

### P. 启动时序与首屏

- boot 时持久化状态还没加载完，**不要**用 `rColor()` 的默认值发令牌（会闪一下默认色）；
  透明度可以无条件发，颜色必须等有条件（见 `applyWp` 注释）。
- 到期轮换要在 `read` 里由服务端直接推进，首屏就是新壁纸，不做二次刷新（v0.2.5）。
- 静态表在版本判定落地前是 `unknown` 版（DOM 仲裁），落地后整表替换 —— 两套不得同时存在于页面。
- 页面直接读 `cfg` 的地方要订阅 `metaRev`，否则导入/Profile 改完界面还显示旧值（v0.2.10）。

### Q. 插件互不越界

不抢共享通道（§B）、不写别人的 slot、不假设别的插件的 DOM 或加载顺序；`dsh-better-sidebar` 是
可选 peer，功能要探测它在不在（`startBetterSidebarWatch`）。宿主对不兼容插件是"跳过并警告"，
宁可放弃功能，也不可将宿主带崩 —— 这条也是 §C 不收窄门禁的另一个理由。
**反向的越界同样要查**：本插件改的是令牌而不是 `background`，所以"不越界"不止是"不写别人的节点"，
还包括"别人的表面吃了我们接管的令牌时会不会塌"——那一类记在 §2-V。
**插件自己抛出去的东西会带走宿主**：四页都包在 `components/ErrorBoundary.tsx` 里
（`ThemeSection.tsx` 用 `<ErrorBoundary t={t}>` 包住），新增页面/入口必须留在它内部；
宿主扩展点（`sidebarRightTabs` / `slots.contribute`）的返回值要判空，注册不上就静默不注册，
不要 throw。层级上本插件从不写第三方节点的 z-index，与其他插件的层级冲突只可能经由
类形状认领发生（§2-G）；插件自有 UI（toast 10001 / 遮罩 999999）必须压过宿主全部模态。

### R. 性能

拖滑块的路径只改 CSS 变量，不重建规则文本（`OPACITY_VARS` / `--dsh-any-*` 的设计初衷）；
observer 回调必须合批 + 早退（`needsPartsPass` + 值签名 + 目标身份三重门）；大壁纸上避免每帧
`getComputedStyle`；采样宿主令牌要按代次缓存（§E 回声条）。

### S. 文档与发布

README 双语；changelog 只留最近两版；`dshReleases` 记录"怎么验证的"（逐 tag diff / 上手实测）；
release 标题与提交主题一致；issue 回复要带根因 + 验证数字 + "重启宿主"提醒。

### T. 层级阶梯与提层（插件写入 × 宿主自升层级 × 其他插件）

宿主侧的 z-index 阶梯（0.2.1-rc.3 产物逐条核实；`overlayLayer` 一条在 0.2.0-rc.1 逐字节一致；
0.3.0-rc.2 的差异单列在表后）：

| 层 | z | 位置 |
|---|---|---|
| dockkit 拖拽 scrim / hint | 10 | dockkit 面板内 |
| 会话标题行（插件提层，§2-F issue #26） | 10 | 中心列内 |
| 列拖拽把手 `.handle` | 11 | frame 直属 |
| `leadingSeat`（shell.leading 槽，平台相关挂载） | 15 | frame 直属 |
| `.overlayLayer[data-shell-overlay]`（shell.overlay 槽） | 20 | frame 直属 |
| dockkit 标签菜单 | 70 | |
| 菜单列表 / HoverCard / 就地 Tooltip（子菜单 101） | 100 | portal 或就地 |
| 模态 root / backdrop | 1000 | |
| toast、portal 模式 Tooltip | 1100 | body |
| 插件自有设置 UI（toast 10001 / 遮罩 999999） | — | 自有节点，必须压过宿主全部模态 |

**0.3.0-rc.2 的阶梯变化**（逐条核实；本插件的五处写入都仍然落在自己的区间里）：

| 层 | 0.2.1-rc.3 | 0.3.0-rc.2 |
|---|---|---|
| portal 菜单 `.portal` / 子菜单 | 100 / 101 | **1100 / 1101**（已高于模态 1000） |
| 就地菜单 `.list` / Tooltip 气泡 | 100 | 100（不变） |
| dockkit 浮动（未停靠）面板 | — | **60** |
| dockkit 停靠单元 / 面板、分隔条 | — | 10（全屏 40）、11 |
| Cordis 面板 | — | **30** |
| AppFrame 抽屉遮罩 / 抽屉侧栏列 | — | **70 / 71** |

`HEADER_BAR_RULE` 的安全论证里"远低于 portal 100"那句要改读（portal 现在是 1100）；提层值 10 本身
不变 —— 就地 `ui-schedule/TaskMenu`（`position:absolute; z-index:100`）仍在，行提层仍然需要。
抽屉模式下宿主的 `.frame[data-sidebar-drawer] .sidebarCol{z-index:71}` 压过插件的
`dab-part-blur-side{z-index:1}`，提层在那里失效 —— 方向是安全的那一侧。

本插件对 z 的全部写入只有五处，安全论证各自成立：

1. 壁纸层 `wpEl` 与 `body[data-ds-dark-theme]::before` 渐变：z -1，body 层最底。
2. 各磨砂垫层：z -1，由宿主的 `isolation:isolate` 关在所属表面内（§2-F）。
3. `HEADER_BAR_RULE` 行提层 z-10（§2-F，issue #26）。
4. `dab-part-blur-side` 磨砂侧栏列提层 z-1（§2-F，issue #32）——**提层上限是 1**：必须留在
   handle 11 / leadingSeat 15 / overlay 20 之下，body 级 portal 全部在其上。网格轨道几何不重叠，
   提层只改悬出列边缘的浮层归属。
5. unknown 适配层的右栏 promotion `z-26/40`：仅当 DOM 无 dockkit 标记才生效
   （`:not(:has([data-dockkit-host]…))`）。受支持的全部 release 都带 dockkit，故在已验证宿主上
   恒为惰性；若未来某 release 去掉 dockkit，这条会越过 overlay(20)，必须重新核对。

**检查路径**（新增任何 z-index 或提层）：
① 对照上表，新值必须落在"需要压过的最高层"与"必须让位的最低层"之间；
② 带提层的元素若含 `:has([role="dialog"])` 豁免，z-index 与 isolation 必须**同进同退**
（§2-F v0.4.2）；
③ 盘点被提层列内的**就地（非 portal）浮层**（§2-G）：提层使整列 subtree 移到相邻列之上，
相邻列的就地浮层反向被压，两侧都要过一遍；
④ 不写第三方节点的 z-index；与其他插件的层级冲突只可能经由类形状认领发生（§2-G）。

### U. 状态所有权与持久化真相（v0.4.0 批次，六种故障模式）

**症状**：设置在会话内正确、重启后回跳；列表项复活；文件名与内容对不上；超大上传静默无操作。

| 故障模式 | 检查路径 |
|---|---|
| 浅拷贝别名：失败路径返回的 shallow copy 被调用方原地增删，污染模块级默认 | 返回嵌套结构一律 `structuredClone`；拿到引用即可能成为写入者 |
| 缓存与磁盘分叉：写失败后按 mtime 的内存缓存仍声称已是最新 | 缓存有效性的唯一真相是磁盘；写前丢缓存，重试成功后再建立 |
| 名称 ≠ 内容：按文件名收养的杂散文件错标 MIME（woff2 被当 ttf 服务） | 类型判定的唯一真相是字节（魔数嗅探），结论落盘 |
| 输入未验：裸字节上传跳过内容校验 | 与 URL 下载、字体上传共用同一条魔数围栏，拒绝时回传原因 + 限额（§2-K） |
| 竞态碰撞：同一毫秒生成的文件名互相覆盖 | 并发生成的名字加随机后缀 |
| 并发写配置共用临时文件名：两个 `writeConfig` 同时落到 `theme-config.json.tmp`，先完成的 `rename` 吃掉它，后一个报 `ENOENT` 且那次设置静默丢失（v0.4.4 引入「最近使用」后暴露——上传在响应**之后**才记录历史，该写入不被调用方 await） | 临时名带随机后缀；判断「能不能并发」要问**有没有不 await 的写路径**，而不是「现有调用方都 await 了」 |
| 内存态未回写：手动激活只推进内存游标，刷新回跳 | 凡"推进状态"的调用点都走服务端 read-modify-write 落盘 |
| **"写入者不止一个"：同一个列表有多条写入路径，其中几条只写、不回传结果**。宿主改了磁盘上的顺序（`touchHistory` 重排、上传置顶），客户端那块界面却还在显示改动前的顺序——用户看到的是"顺序已经更新了，但缩略图没刷新"。根因不是没写，而是**写完之后没有任何东西把新顺序送回渲染方**：客户端只有"轮询"或"下一次别的操作顺带重读"两条路，两条都晚于本次点击（v0.4.5，「最近使用」缩略图条） | **每一个改写该列表的入口都必须把改写后的列表随响应返回**，客户端在同一动作里直接采纳，不做独立轮询——轮询与写入并发时，先发的读可能后到，用旧顺序覆盖新顺序。检查路径：① `grep` 出该列表的**全部**写入点（本仓库：上传/网址/轮换/恢复/删除/重排六处），逐个确认返回值带上了列表；② 确认客户端没有第二条获取路径（`refreshHistory` 式的轮询必须删掉，删掉后 `fetchWallpaperHistory` 也成了死代码）；③ 断言写成"点击后响应里的顺序 = 期望顺序"，并**故意删掉返回值验证断言会红**（否则测的是本地重算而非响应契约） |

实例全部出自 `50cdb5a`（v0.4.0）。防线：`scripts/smoke.mjs` 的落盘往返断言 +
每种模式各一条负路径用例。

**「最近使用」列表的写入者清单**（v0.4.5 统一，新增入口必须接进这张表）：

| 入口 | 写入函数 | 返回列表 |
|---|---|---|
| 本地上传 | `recordImageHistoryFromSlot` | ✅ |
| 从网址 | `recordImageHistory` | ✅ |
| 轮换项切换（图片） | `recordImageHistoryFromSlot`（缩略图取 `RotationItem.thumb`） | ✅ |
| 轮换项切换（视频） | `recordVideoHistory`（`rotationSet` 按实际落入前台的 `applied.kind` 分派；走图片记录器 = 给 100 MB 级视频再存一份副本） | ✅ |
| 上传视频 | `recordVideoHistory` | ✅ |
| 恢复历史项 | `touchHistory`（置顶重排） | ✅ |
| 删除历史项 | `handleHistoryRemove` | ✅ |
| 到期轮换（`read` 内服务端推进） | `recordImageHistoryFromSlot` / `recordVideoHistory`（按 `applied.kind` 分派，v0.6.9 补上） | ✅（随 `read` 的 `config` 返回） |


### V. 跨插件令牌所有权 —— 别的插件的表面也吃我们接管的令牌

**症状**：装某个第三方插件后，它的一块表面整体透明化、文字与底下滚动内容叠在一起；本插件的滑块表里没有任何一条规则指向它。

**根因模式**：我们不改 `background`，改的是**令牌**（`body{--dsw-alias-bg-base:var(--dsh-any-op-bg)!important}` 等，§2-A / §2-I）。凡是从这些宿主令牌取色的表面——**不管它属于宿主还是属于另一个插件**——都会跟着滑块变透明。第三方插件按"这个令牌恒不透明"的假设画的底板，在我们的默认值（`opacities.bg = 0`，全新安装什么都不画）下就什么都不画了。

**实例（v0.4.2）**：dsh-better-display 的吸顶总结栏。它的四条车道（`Reader.module.css:13 / :17 / :558`）全部 `background:var(--dsw-alias-bg-base)`，还特意把 `backdrop-filter` 关掉（`:538`、`:546`）——因为它原本靠不透明底板遮住滚过去的正文。`--dsw-alias-bg-base` 正是「主界面」透明度接管的那个令牌 → 底板消失 → 总结栏文字与正文重叠。

**宿主自己的新表面也算消费者**（v0.6.9）：0.3.0 的 `MenuSurface` 在 macOS 多 portal 一个 `.backing`
（`position:fixed; z-index:-1; background: var(--dsw-alias-bg-base)`）到 `document.body` —— 它和壁纸层
同为 body 级 `z-index:-1`，按树序画在壁纸**之后**。清点被接管令牌的消费者时，宿主自己新加的表面
要和第三方插件的一起数。

**检查路径**（新增/改动任何被接管的令牌，或接入任何会画表面的第三方插件）：

1. **谁在读这个令牌**：`grep` 宿主安装产物 **和 `~/.dsh/profiles/<档>/node_modules/` 里各第三方插件的产物表**（第三方插件的 CSS 以它 `lib/client.js` 里的内联字符串为准，与 `src/` 逐条对照；哈希前缀每次构建都变，`EiJPLW_` 与 `fSkBFq_` 是同一逻辑表的两个构建）。只 grep 宿主 = 漏掉这一整类。
2. **它有没有自己的对策**：dsh-better-display 有 `data-reader-glass`「皮肤模式」（`store.ts:52` 默认关）——它自己把底板撤成 `transparent` 并把水洗挪到按钮上（`:585-598`、`:602-609`）。**已带对策的表面不要再替它决定**，用 `:not(它的对策标记)` 整条排除。
3. **钉值怎么钉**：在**绘制元素上就地重发那个令牌**，不要改 `background`——元素自身的声明恒胜 `body` 上那条 `!important` 的**继承**值，所以不需要 `!important`（§2-E「同令牌 + 同选择器 + 同优先级」那条在这里不适用，因为对手是继承不是声明）；令牌也保证不会退化成 `var()` 指向未写属性（§2-E 自引用回退那条）。但**不要为了省事把 `box-shadow` 缝隙底板一起留着**：不透明时同色补漆看不出来，20% 之下每一处两块底板交叠就变成 0.2+0.2 的深色带——v0.4.2 第一版就是这么留下三条缝的。
4. **多条吸顶带要合成一块，不要各画各的**：找那个"今天什么都不画、盒子正好覆盖整叠带"的元素当唯一绘制者（这里是 `.turnStickyLanes`：`:27` 无 background，`:556` 已把两个孩子压成 `position:static; z-index:auto`），其余表面一律 `background:transparent;box-shadow:none`。要吃掉上方那条带：`padding-top: X; margin-top: -X`，并把 `top` 同步减去 X —— 内容一格不动，只有绘制范围长出去了（实测：开关前后 column 高度与首段 `top` 完全一致）。**能不能合并由 z 阶梯决定**：工具栏道 z-7 在包裹层 z-6 之上，所以它的文字仍画在我们的板子上面，可以吞；实时折叠行 z-5 在之下，吞它就等于把它的文字盖掉（试过、量过、撤了）——所以那种状态留两块相邻的板。
5. **颜色仍要跟主题，只有密度钉死**：字面量取自 `paletteTokens() ?? readHostOpacityTokens()`（与 `applyExemptDefaults` 同一入口、同一个 funnel 调用），解析不到就**一条都不发**。
6. **磨砂能不能压在它身上**：照 §2-F 三宗罪逐个数——它有没有就地（非 portal）浮层、有没有 `position:fixed` 后代、展开体是不是它的后代。dsh-better-display 的展开体是车道的**兄弟**（`Reader.tsx:663` vs `:648`），diff 面板是 in-flow `static` 行（`DiffPanel.tsx:109`），定位后代全是自包含对（`.think`/`.thinkText`、`.numberRoll*`），图片预览走 `<dialog>` 顶层 → 可以压。它自己的产物表里就有 `backdrop-filter:blur(12px)` 挂在这些 sticky 车道上，Chromium 认这条。
   **磨砂要糊得住东西，得有一整块够高的盒子**（v0.4.2 实测，同一页同一滚动位，量水平边缘能量）：逐条各画各的 40px 小盒时代，钉上滑块后 edge 3.04→**4.52**（不降反升——20% 底板把对比抬高了，模糊全落在边缘衰减区，等于没糊）；合并成 120px 一块后 edge 3.61→**0.70**，与"同样 20% 底板 + blur(30px) 的 fixed 对照"（**0.73**）吻合，而"同样 20% 底板、不磨砂"的对照是 **3.58** ≈ 无遮挡 3.81。结论两条：**底板单独什么遮不住，磨砂才是承重的**；而**磨砂要生效，盒子必须合并**——所以 §2-V 第 4 条不是审美，是功能。判据用边缘能量而不是看截图，是因为截图会被"测完开关序列后停在 OFF 再截"这类自摆乌龙骗过去（真发生过）。
7. **识别只用结构标记，并证明它不撞宿主**：新选择器里的每个属性名都要在宿主安装产物里 grep 一遍（`grep -rl --include=*.js` 跑遍 `versions/<v>/node_modules/.pnpm` 的 97 个 `lib/client.js`），0 命中才允许写进规则；同时优先用**对方自己也在用的**标记（它内部 `closest('[data-dsh-better-display]')`，所以那名字是它自己的契约）。改名即失效 = 保持对方原样，这是特性不是缺陷（§2-E CSS Module 那条）。
8. **整钉一张表，开关一撤到底**：合并后的几何（`padding-top` / 负 `margin-top` / `top`）、磨砂、底板字面量**全部写进 `style[data-plugin="…-reader"]` 这一张动态表**，不进 `buildStaticStyles()`。原因：`「保护第三方表面」`关掉时必须能整张撤下——静态表里留一半、动态表撤一半，会留下"几何还在、颜色没了"的半截状态。静态表是本插件与**宿主**的契约，第三方兼容不属于它（`styles.ts` 里那条注释就是这条）。
9. **检测自动、保护登记**：`src/client/third-party.ts` 开机扫 `head` 里所有 `style[data-plugin="<包名>"]`（第三方插件挂自己表的通用约定），把读了 `OWNED_TOKENS` 的点名进日志——已登记的一行说明，未登记的 `console.warn` 并邀请把该行发过来。**不要**把未登记的表面自动钉值：猜别人哪块该亮就是 §2-G 那条有代价的启发式。加一个插件 = `THIRD_PARTY_PINS` 一行 + 它的 CSS。
10. **兼容开关不进外观快照**：`protectThirdParty` 是行为开关（同 `fontEnabled`），**故意不写进 `ProfileAppearance` / `currentAppearance` / `applyAppearance`**——换一套外观不该顺手改变另一个插件的画法。它仍要走完 §2-A 的宿主半三处 + 客户端两处 + `smoke.mjs` 断言（含"非布尔值塌回默认"，别把 `"false"` 字符串当成真）。
11. **钉值本身零运行时**：那张表由 `applyWp` / 开关两处直接写，**没有**为它设的 observer、不向对方 DOM 写任何节点/类/属性、也不需要读 `getComputedStyle`（密度来自我们自己的调色板入口）。因此 §2-O 的 teardown 只有一件事：`teardownWp()` 撤表。开机自检**才**是那个观察者——它订阅 `head` 的 childList（§R：只在新出现的 `style[data-plugin]` 且非自家表时重扫，实测 6 次无关 head 变更 0 重扫、1 次迟到插件表 1 点名），退订函数交给 `ctx.effect` 回收。两者别搞混：*检测有观察者，保护没有*。

---

## 3. 改动 → 必查映射

| 你改了这个 | 必须同时检查 |
|---|---|
| 任何配置键（增/改名/改默认） | §2-A 五处 + `scripts/smoke.mjs` 断言 + i18n 标签 + `ProfileAppearance`（要不要进 Profile） |
| 删除一个功能 / 配置键 | §2-A 五处 + §2-K 末两条（存量值变成什么写成显式规则并断言；删掉的键进 `LEGACY_CONFIG_KEYS`）+ i18n 双语同步 + README 与 `example_img/` + 失去引用者的常量连根删（§2-D） |
| 一条 CSS 规则（`wallpaper.ts` 常量） | `styles.ts` 里的**位置**（谁该赢）、优先级、`0` 与"未设置"两种取值各画出什么（§E 第 2 行） |
| 认领 / 标记逻辑 | 单一持有者摘除、空态排除、portal 与就地两种形状、误认领邻居（dockkit / antd / 输入位）、teardown 能摘干净（§O） |
| 磨砂（任何 `backdrop-filter`） | 是否压在宿主部件上（三宗罪）、模态撤隔离、`0` 的语义、宿主同名令牌是否被覆盖；磨砂列若带提层（`dab-part-blur-side`），overlay(z-20)/模态豁免（z-index 与 isolation 同进同退）/portal 层的次序要逐个核对（§2-F v0.4.2） |
| 版本事实（新宿主） | §C 四处 + §D 三处 + `dshReleases` + README 兼容性段 |
| 路由 / RPC 通道的注册（`apply` 里的 `webServer.register`） | §2-B 鉴权形状：两条形状都要能跑（smoke 第 8 段），`auth` 字段只加在新宿主上，每个表面维持它一直以来的策略 |
| 被接管令牌的语义（`--dsw-alias-bg-base` / `-layer-*` / `--dsw-specific-*`），或新接入一个会画表面的第三方插件 | §2-V 十一条：grep 遍宿主**与已装第三方插件的产物表**找消费者、对方自带对策（glass）就排除、钉值钉在令牌上而不是 `background`、多条吸顶带合成一块（合并与否由 z 阶梯决定）、颜色跟主题只有密度钉死、磨砂能否压在它身上按 §2-F 逐个数、选择器每个名字都要 0 命中宿主才算数 |
| 视频 / 媒体播放参数（速度、循环、静音、缩放） | §2-O 末条：策略集中在幂等的 `applyVideoPlayback`，每次 apply 调用；改动前先取消上一次排下的定时器（否则旧参数仍会触发）；定时器回调核对元素身份；teardown 取消定时器 |
| 设置项的粒度（全局 ↔ 每个对象独立） | §2-K 末条：先定"身份"（路径 / id / 内容哈希）再定存储；身份缺失时必须有默认值而不是合成键；键裁定严于值裁定；映射要有条数上限并说明淘汰顺序 |
| 滑块 / 选择器 UI | `onInput` 与 `onChange` 两条路径都落值；`metaRev` 订阅；禁用态与越界值；双语标签 |
| 取色 / 明暗 | 强制方向 × 主题色明度 × 壁纸 verdict 的 2×2×3 组合；无主题色分支；皮肤注册（§N） |
| 新增取色调用点（自动取色、轮换、换图/换视频后跟随） | §2-J 末两条：调 `extractBackgroundColor()` 这一份，不复制取色实现；取色必须在**快照/URL 落地之后**——视频看 `captureAndApplyVideo` 的 `.then()`，`rWp()` 在快照写入前是旧帧或 null |
| 轮换档位 / 池语义 | 池项一旦支持新媒材，按 §2-K「同一策略适用于轮换池」三条核对（删除只删 `file`、normalize 先指针后副本、历史按 `applied.kind` 分派）；数学只改 `src/shared/rotation.ts`（§0）；给轮换接**新调用点**时逐个数一遍推进者——服务端 `read`、客户端 tick / boot 回退 / 启用开关 / 手动按钮——`reload` 档 `rotationDue` 恒为 true，多接一个就多一处"每次都切"（§2-H v0.4.1） |
| 上传 / URL 拉取 | 上限与错误回传、MIME 落盘、`revokeObjectURL`、失败不留半个槽位 |
| 新增一种"最近使用"条目 / 改其存储策略 | §2-K 末三条：大体积媒体只存指针、桌面端专属要有降级、指针指向存储之外必须有失效态（`historyAlive` 灰掉 + `historySet` 回传 `source missing`）；记录在**响应之前**完成并把结果列表随响应返回（§2-U 末条），历史失败不得连带失败主操作 |
| 让某个动作进入"最近使用" | §2-U 末条：**每一个改变当前壁纸的入口都是写入者**——上传、从网址、轮换项、恢复历史项。新入口要复用 `recordImageHistory` / `recordVideoHistory` 这一个漏斗（插头部 → 去重 → 截断），不要另写一份；缩略图必须由调用方给全（宿主没有图像解码器）：轮换项直接用 `RotationItem.thumb`，网址项由浏览器先渲染 |
| 新增 z-index / 提层 | §2-T 阶梯核对：提层上限、dialog 豁免同进同退、被提层列的就地浮层盘点、body 级 portal 次序 |
| 状态"推进"类改动（游标、缓存、收养） | §2-U 所有权核对：真相在磁盘还是内存、深拷贝、魔数而非文件名、写失败路径 |
| 任何**按 DOM 标记遍历其它插件**的逻辑（如 `third-party.ts` 的扫描） | 必须在**真宿主页面**量过：宿主自己给每张表打 `data-plugin`（实测 157/172 张是 `@deepseek-ai/`），先判命名空间再截断、再聚合；mock 只会给你一张表，永远测不出来 |
| 新增运行时文件 | `package.json` 的 `files` + `exports`（§0） |
| `lib/` | 一定要 `npm run bundle`，产物和源码同批提交 |

---

## 4. 四条测试路径：能证明什么

1. **`npm test`（宿主半侧真机）** —— 唯一能证明"配置真的落盘、真的读回、Profile 真的带"。
   它用一个临时 `DSH_HOME` 起真实 `lib/index.js` + 真 HTTP，不触碰本机 `~/.dsh`。
   *不能*证明任何视觉 / CSS。

2. **浏览器 mock（file:// 页 + 真实生成样式表）** —— 把 `buildStaticStyles()` 和宿主安装产物里的
   CSS 原文装进同一页，用 `getComputedStyle` 量 computed 值。做法：写一个临时 entry 引
   `styles.ts` / `header-tag.ts` / `wallpaper.ts`，`npx rolldown <entry> -o out.js -f iife -p browser`
   打成 IIFE 再在 mock 里调用 —— 测的是**真代码**，而非复制副本。
   能证明：层叠胜负、令牌是否落到 `.material`、类名形状是否匹配、认领后属性是否写上。
   **不能**证明：像素遮挡、模糊的观感、任何需要绘制的东西。
   已知环境限制：内置浏览器视口 0×0 且 `visibilityState=hidden` → 截图 / `elementFromPoint` 不可用，
   **rAF 不触发**（要么先把 rAF 换成 `setTimeout`，要么像 v0.3.9 那样让代码不依赖绘制）。
   无内置浏览器时，headless Chrome 的 `--dump-dom` 可替代：把结果写进 DOM 再读取，可覆盖
   本路径的全部用途（v0.4.2 审计即以此完成）。
   **mock 覆盖不到的两类**（v0.4.2 都是先过了 mock、后在真宿主上才抓到的）：
   ① **页面上同类节点有多少**——mock 只挂一张宿主样式的表，真实 `<head>` 里是
   **172 张 `style[data-plugin]`，其中 157 张属于 `@deepseek-ai/`**：任何"按标记遍历第三方"
   的逻辑，成本与误报只有在真页面才量得出来。② **名字截断 / 归一化的顺序**——
   `'@deepseek-ai/x'.split('/')[0]` 得到 `@deepseek-ai`，之后再拿 `startsWith('@deepseek-ai/')`
   去判宿主就永远不成立；判定必须在截断**之前**做。

3. **真机 `dsh web`** —— 唯一能证明"用户拖这个滑块，那块表面真的变了"。
   ```bash
   # 配置档 dabtest 里是 link:D:/Code/dsh-plugin/dsh-any-background，改完重启即生效
   cd "C:/Users/12997/AppData/Roaming/in.dsh-plug.dsh-launcher/versions/<宿主版本>"
   ./node_modules/.bin/dsh dabtest --no-open --port <空闲端口> > web.log 2>&1
   # web.log 里那行 "dsh web: http://127.0.0.1:<port>/?token=…" 才是可访问地址（裸访问是 401）
   ```
   纪律：① 测前 `cp ~/.dsh/.dsh-any-background-data/theme-config.json` 备份，测后逐字节还原并核对
   （**拖滑块就是改用户配置**）；② 只终止**自己**启动的端口进程；③ 服务端 9ms 有响应而 CDP 全超时 =
   浏览器标签页卡死，不要误判为插件死循环（与已提交版本做 A/B 可以区分，v0.3.9 即以此排除）；
   ④ 要看改的是哪张表，读 `style[data-plugin=…]` 系列（§0 末行）。
   页面内交互（悬停出 tooltip、拖滑块）可用独立 headless Chrome + CDP（`Input.dispatchMouseEvent`）
   驱动，v0.4.2 的真机 A/B 即以此完成。

4. **桌面版** —— Windows 专属行为（条带、原生按钮区、`--dsh-frame-chrome-top`、app-region）
   只有桌面壳能验。**无法自动化时必须在报告里明说"这条我没跑过"**，不要拿 web 的结果代替。

**事实来源优先级**（写适配 / 查结构时）：宿主源码对应 tag > 安装产物里的 CSS 原文
（`versions/<v>/node_modules/.pnpm/@deepseek-ai+dsh-client-ui-*/…/lib/client.js` 内联字符串，
哈希类名以这里为准）> 规范文档（MDN）> 推断。子代理 / 工具给出的"宿主有这个东西"必须自己 grep
一遍再动手 —— 本仓库曾出现宿主 API 与文档路径被工具凭空生成的案例。

---

## 5. 红线（每一条都对应一次已发生的返工）

1. 不在样式 / 逻辑代码里比较版本号；只问 adapter。
2. 不收窄版本门禁、不 fail closed。
3. 不把 `backdrop-filter` 直接压在宿主部件上。
4. 不发指向未设置变量的声明（宁可不发）。
5. 不为了"看起来对"引入会改变部件状态的门控（`:has()` 撤霜那类）。
6. 不替宿主的盒子决定 `position`；要垫层就按 `setBlur` 的守卫式内联写法。
7. 不碰共享 `/api` 通道；不拿 `localStorage` 当唯一持久化。
8. 不提交未重建的 `lib/`；不漏 `npm test` 的新键断言。
9. 不猜宿主结构；引号里必须是读过的 `文件:行`。
10. 报告里不把"没测"说成"测过"。

### 5.5 git / 发布纪律

- 只提交本次改动相关文件，**不用** `git add -A`；提交前 `git status` 复核没有 `tmp-*`、壁纸、
  `theme-config.json`、日志。
- 已推送的提交不 amend、不强推；要改就新提交。
- 版本三连：`package.json` version + changelog（两份 README）+ 提交主题里的版本号必须一致；
  发 release 时标题与提交主题对齐（历史 tag 不全，不得假设每个版本都有 tag）。
- 推送 / 发 release / 关 issue 属于对外动作，未获明确指示不做。

---

## 6. 维护本文件

每修完一个**新类型**的 bug，必须回来做三件事，否则同类问题一定会再犯：

1. 在 §2 增/补对应类别：症状、根因模式、检查路径、带出处（commit 或 issue 号）的实例。
2. 能自动化的补一条断言：配置类进 `scripts/smoke.mjs`，CSS / 层叠类进 §4.2 的 mock 流程。
3. 若新增了"改 X 必查 Y"的关系，补进 §3 表。
