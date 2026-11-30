# MWFH

轻量远程控制与文件传输工具，基于 Electron，支持 Windows / macOS / Linux（含 UOS）。

## 功能

- 文字与文件传输（HTTP 信令，动态密钥鉴定）
- 远程观看对方屏幕（WebRTC）
- 远程键鼠控制（DataChannel 传 16bit 量化坐标，本地 koffi 同步注入）
- 被控时隐藏系统光标：Windows 用 SetSystemCursor 透明化 + GetCursorInfo seed 分级重隐（TightVNC 同类方案），Linux 用 XFixesHideCursor 服务端隐藏，macOS 用三层方案（官方隐藏 + SetsCursorInBackground + seed 分级重隐）压住 Dock/菜单栏箭头；本地一动立即恢复真实指针，远端注入不误触发恢复，断开自动恢复
- macOS 画面层双保险：原生 ScreenCaptureKit `showsCursor=false` 从采集源头去掉指针，主控端画面与被控端肉眼都看不到箭头
- 光标隐藏与键鼠注入均基于 koffi FFI，无 C++ 编译产物（macOS 采集 helper 为 Swift 编译产物）
- 日志只落本地数据库与页面追踪面板，终端与开发者控制台均静默

## 环境要求

- Node.js 18+（含 npm）
- Windows 10+ / macOS 11+ / Linux X11 会话（UOS 需 X11，Wayland 下透明光标替换不可用）；macOS 原生无光标采集需 14+ 且授予屏幕录制权限
- macOS 被控端必须给应用授予「辅助功能」权限（系统设置 → 隐私与安全性 → 辅助功能），否则 `CGWarpMouseCursorPosition` / `CGEventPost` 会被系统拒绝，表现为鼠标不动、点击无效；追踪面板会记录「macOS 光标定位失败」及权限提示
- 依赖安装：

```bash
npm install
```

## 启动

```bash
npm run dev
```

部分环境需要关闭沙箱：

```bash
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npx electron . --no-sandbox --disable-gpu
```

UOS / Linux 需指定 X11：

```bash
npm run dev-uos
```

> WorkBuddy 等宿主会注入 `ELECTRON_RUN_AS_NODE` 与 `NODE_OPTIONS`，导致 Electron 被当纯 Node 运行、打包器被拦截。遇到 `ipcMain is not defined` 或打包卡死时，命令前置 `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS`。

## 启动参数

| 参数 | 说明 | 默认值 |
|---|---|---|
| `--port=<端口>` | HTTP 信令与文件传输监听端口 | `5216` |
| `--dbDir=<目录>` | 数据库与日志存放目录（驼峰写法） | 系统应用数据目录下的 `mwfh` |
| `--debug` | 开启调试级日志（仅内存，不落库） | 关 |

参数支持 `--key=value` 与 `--key value` 两种写法。数据目录默认位置：

- Windows：`%LOCALAPPDATA%\mwfh`
- macOS：`~/Library/Application Support/mwfh`
- Linux：`~/.local/share/mwfh`（或 `$XDG_DATA_HOME/mwfh`）

## 使用流程

两端各自启动程序，先设置通讯密钥（两端一致），再配置节点：

1. **设置本机名称**：用于对方节点列表显示。
2. **设置通讯密钥**：留空则不鉴权；设置后双方需一致。
3. **添加节点**：填入对方地址与端口，例如 `192.168.1.20:5216`。
4. **观看 / 控制**：在节点列表点"观看"或"控制"。控制模式下鼠标在观看画面内移动即映射到对方屏幕；点击的抬起监听挂在 window 上，鼠标移出画面再释放也能正确抬起，下一次按下前会补发丢失的抬起事件。抬起事件不再以「本次是否按下」为门槛——窗口失焦会清空按下集合，若此时吞掉抬起，被控端会残留按下态导致后续点击全部失效；多发一次抬起是幂等的，能顺带复位。被控端另有按键看门狗：任何按键/按钮按下超过 8 秒未抬起就自动释放全部，即便抬起事件在通道重建时丢失，系统左键也不会卡死。这两层配合后不会出现「点一次或用一会之后点击失效、本地动一下鼠标又短暂恢复」的循环。
5. **被控**：对方发起连接后自动进入被控模式，窗口最小化；本机鼠标静止 3 秒后隐藏系统光标，本地一动鼠标立即恢复真实指针（随时可接管），对方断开后自动恢复。三端方案：Windows 用 `SetSystemCursor` 把 13 种系统光标形态整体换成全透明 HCURSOR（TightVNC/RealVNC 同类方案），并用 `GetCursorInfo().hCursor` 作 seed 探测——全屏应用自绘光标或 `SPI_SETCURSORS` 方案重载把箭头写回时立即重装透明，否则低频兜底；Linux 用 `XFixesHideCursor(root)` 在 X server 端隐藏，应用无法自绘夺回、无需对抗；macOS 用三层方案：官方 `CGDisplayHideCursor` 引用计数打底、`SetsCursorInBackground` 私有属性让后台隐藏状态全局生效、`CGSCurrentCursorSeed` 探测 + 分级重隐对抗 Dock/菜单栏/切应用时系统把光标"复活"；物理落点直达真实坐标（含 Dock），不再拉回工作区。画面层再由原生 ScreenCaptureKit `showsCursor=false` 从采集源头去掉指针，保证主控端画面也无箭头。注入前先检测本地物理输入（系统最后输入晚于最近注入基准即判定接管），开启 3 秒接管窗口：窗口内远端注入不再把指针盖回隐藏，本地可连续操作；本地静止 3 秒后自动重新隐藏。
6. **传文字**：在输入框粘贴内容点"发送文字"，接收端在追踪面板点"复制"取原文。PowerShell 指令含反斜杠、引号、`$`、换行均原样传输；复制走主进程系统剪贴板，`file://` 页面下不会因浏览器安全策略报错。
7. **传文件**：选中文件发送到节点，接收路径可在设置里改（留空用系统下载目录）。支持几百兆大文件——接收端流式落盘不占内存，已关闭服务端 5 分钟请求超时（不再报 408）；上传改用进度看门狗——每 30 秒检查一次，只要在持续收发字节就永不超时，只有连续 10 分钟零进度才判「文件上传超时（已发送大小）」，不再因 TCP 背压/写盘等待被固定 socket 空闲超时误杀。发送方在追踪面板记录「开始发送文件」「文件发送完成」（含大小与耗时），接收方记录「开始接收文件」（含来源地址）「文件接收完成」（含大小与耗时），双方进度一目了然。接收端落盘失败会回传带真实原因的 500，发送端收到响应立即停止推送文件体，不会再出现裸 `write EPIPE`；连接意外中断时提示「连接被对方中断」。

画面按 `object-fit: contain` 等比显示，黑边区域不产生坐标，鼠标移到画面有效区即可精确映射。

### 键鼠注入后端

项目用 `koffi` 直接调系统 API，不再依赖 nut.js / libnut 原生 addon：

| 平台 | 鼠标定位 | 按键与滚轮 |
|---|---|---|
| Windows | `user32.dll!SetCursorPos` | `mouse_event` / `keybd_event` |
| macOS | `CGWarpMouseCursorPosition` | `CGEventCreateMouseEvent` / `CGEventPost` |
| Linux | `libXtst!XTestFakeMotionEvent` | `XTestFakeButtonEvent` / `XTestFakeKeyEvent` |

对比 nut.js：无需随包携带三端 libnut 预编译二进制（Electron 42 ABI 易踩坑），注入为同步 syscall，无 Promise 排队；鼠标移动从采集到注入只有一次浮点乘法。

传输侧：坐标量化为 `0..65535` 整数（`qx/qy`），1920 宽下每级 0.029px；移动采用尾随节流（默认约 83fps，窗口内只发末次坐标），每个事件带单调序号 `s` 防止乱序回退。重放热路径复用归一化坐标、量化像素与 macOS 最近落点对象，Windows 扫描码按虚拟键缓存，显示参数未变化时跳过物理像素重算。DataChannel 拆为两条：**控制通道**（点击/按键/心跳/释放）`ordered:true` 可靠有序，必达且不乱序；**移动通道**（移动/滚轮）`ordered:false, maxRetransmits:0` 无序不可靠，过期包直接丢弃。移动通道未 open 时首个移动退回控制通道。切勿把 `ordered:true` 与 `maxRetransmits:0` 混用——丢包后有序通道队头阻塞，SCTP 缓冲堆积会导致点击失效与画面卡顿。被控端窗口最小化后 Chromium 会节流隐藏页面的定时器，心跳轮询（200ms 检测 / 2 秒超时）被拖慢，对方断开后本机感知不到：启动时关闭后台定时器节流与渲染器后台化，并在控制通道 `onclose` 时立即触发统一断连，不依赖轮询；通道 `error` 事件在 Chromium 中常无 `message` 字段，按关联错误与事件类型输出可读原因并同样走统一断连，日志不再出现 undefined；被控断开用遮罩状态做幂等，`bye`、心跳超时、通道关闭、通道出错多路触发只清理一次。屏幕采集限制 30fps 降低编码压力。画质与延迟：采集按 `width:3840 / height:2160` 请求原生 4K（不再把 4K/Retina 屏降采样到 2560×1440），编码 `contentHint=detail` 保文字细节、`maxBitrate=20Mbps` 为天花板、`minBitrate=0` 让弱网码率能下调、`degradationPreference=balanced` 弱网同时降分辨率与帧率（不再死守分辨率产生大帧堆积）。编码参数不与 `degradationPreference` 同时下发 `scaleResolutionDownBy` / `maxFramerate`，采集端已按 30fps 约束，这两个字段无需重复下发。下发前按白名单重建参数对象，剔除 `getParameters()` 带回的 `ssrc` / `rid` / `transactionId` 等只读字段——原样回传会触发 Chromium 的 `Read-only field modified in setParameters()`，码率与降级策略全部写不进去；自适应降档共用同一白名单，避免「日志显示降档、码率实际没变」。完整参数仍被拒时自动降级为只下发码率，核心设置不受影响。文字为小请求，10 秒未响应即放弃该节点，失败日志写明等待时长并区分超时（对方在线状态与地址端口）和 403（通讯密钥）两类排查方向，不影响其他节点广播。接收端同时把远端视频轨道的 `playoutDelayHint` 与 Chromium 接收器的 `jitterBufferTarget` 设为 0，抖动时直接取最新帧而不缓冲积压。发送端每 2 秒读 `getStats`：除实测发送速率与 RTT 外，还取编码器的 `qualityLimitationReason=bandwidth` 与远程丢包率 `fractionLost` 作为拥塞信号——编码器明确报告带宽受限时单轮降档，其余信号累计两轮；带宽估计 `availableOutgoingBitrate` 用于判断升回时机，降档后留 8 秒冷却避免码率在临界点震荡，下限 1.5Mbps。画面静止时编码输出本就很少，不会据此误判带宽不足。发送热路径对对象输入只序列化一次，可靠控制通道待发字节超过 512KB 时跳过追加移动消息而控制消息保持送达，通道写入异常按 3 秒限流。这样键鼠走 SCTP 小包始终跟手，画面延迟稳定在亚秒级。编码参数写入成功不记日志，码率调整与浏览器拒绝只写追踪面板，不打印 console/F12。

Windows 用 `SendInput` 的 `MOUSEEVENTF_ABSOLUTE` 做定位（一次调用完成，无 `SetCursorPos` 与 `mouse_event` 之间的 hit-test 竞态），按键事件单独提交、**不带** `MOUSEEVENTF_MOVE`：早期方案在 down/up 时各附带一次绝对坐标并把光标锚回按下点，83fps 下每次点击产生多次物理移动、光标明显跳动卡顿；现在定位只由移动事件负责，按下/抬起只落在当前光标位置，任务栏与桌面照常命中。看门狗释放残留按键同样只发按键不打乱光标位置。INPUT 缓冲与 `GetSystemMetrics` 结果在会话内复用，移动热路径不再反复跨 FFI 边界。

光标隐藏方案（分平台最优）：被控期间隐藏系统光标，本地物理动鼠标时一次 `show()` 恢复真实指针，随时可接管。

- **Windows**：`SetSystemCursor` 装 1x1 透明 HCURSOR（AND/XOR 掩码全 0），覆盖全部光标形态（箭头、IBeam、等待、缩放等）；备份原始句柄逐个恢复，兜底 `SystemParametersInfoW(SPI_SETCURSORS)` 重载方案。`GetCursorInfo` 读当前 hCursor 作 seed，应用自绘光标/方案重载导致形态变化时立即重装透明光标（重建时新建 HCURSOR、替换失败及时 `DestroyCursor` 避免 GDI 句柄泄漏），seed 未变按 1.2 秒低频兜底，避免 40ms 轮询每轮重建 13 个光标。
- **Linux**：`XFixesHideCursor(root)` 在服务端隐藏窗口及其全部后代光标（`libXfixes` 缺失时退回全 0 位图 `XCreatePixmapCursor` + `XDefineCursor(root)`）。必须走 XFixes：`XDefineCursor(root)` 只影响未自设 cursor 的窗口，应用窗口的箭头/IBeam 会自行绘制，root 透明光标在这些窗口上完全无效。hide/show 是计数语义，后端按状态边沿各调用一次，40ms 轮询不累加、退出一次 show 即归零。XFixes 是服务端持久隐藏、应用无法自绘夺回，无需 reassert（提供空实现仅为三端 API 形态一致）；透明 cursor 改为惰性创建，XFixes 可用时不占用 X 资源。
- **macOS**：三层方案，参照 TinyHand / CursorIdleHider 开源实现。① `CGDisplayHideCursor(CGMainDisplayID())` 官方隐藏，引用计数、进程退出自动清零；② `CGSMainConnectionID` + `CGSSetConnectionProperty(cid,cid,"SetsCursorInBackground",kCFBooleanTrue)` 私有属性经 `dlopen`/`dlsym` 动态解析，让后台进程的隐藏状态全局生效（符号缺失时优雅降级只靠 ①③）；③ `CGSCurrentCursorSeed` 探测 + `reassert` 分级重隐：seed 变化（Dock/菜单/切应用改写光标）立即重隐，否则按最小间隔限速——Dock/菜单栏热区每轮 40ms 对抗、普通区 1.2s 兜底。macOS 的 Dock 由 WindowServer 独占光标控制，透明 NSCursor、覆盖窗口、单层官方隐藏全部压不住 Dock 自己画的箭头，三层方案才真机有效。

**画面层双保险**：系统层隐藏只管真实屏幕，管不到 Chromium `getDisplayMedia` 合成进视频帧的箭头（该 API 从未实现 `cursor:'never'`，crbug 394133543）。macOS 另走原生 ScreenCaptureKit helper，`SCStreamConfiguration.showsCursor=false` 让画面从源头不含光标；helper 把 JPEG 帧经 IPC 推给渲染进程画到 canvas，`captureStream()` 生成视频轨交给 WebRTC。其它平台回退 `getDisplayMedia`。两层独立：系统层保证被控端肉眼无箭头，采集层保证主控端画面无箭头。

物理落点直达真实坐标（含 Dock），不再钳回工作区：新方案靠三层隐藏压住 Dock 箭头，无需把落点拉回工作区规避 hover；点击事件坐标与物理落点统一取 `lastPos`，Dock 图标照常命中。

注入基准：`keybd_event` / `CGEventPost(HID)` / XTest 会刷新系统"最后输入时间"，因此注入播放完成后由 `markInjectedAt()` 读 `idleMs` 反推系统实际记录的最后输入时刻，并开启 600ms 抑制窗口；被控态轮询在窗口内不信任系统空闲时间。注入停止后恢复真实检测，`now - ms` 晚于 `lastInjectAt` 超过 60ms 即判为本地物理输入、立即恢复真实指针；容差收敛到 60ms 是为了让注入刚停下的那次本地移动也能立刻接管。`lastInjectAt` 只在进入/退出被控（`startAutoHide`/`stopAutoHide`）时重置，本地接管 `show()` 不清基准。`resync()` 在托盘/Dock 点击后登记注入时刻并重设透明，仅被控态生效。

macOS 的按钮/滚轮事件坐标取 `CGWarpMouseCursorPosition` 定位时同步写入的 `lastPos`，不再固定传 `(0,0)`，也不读 `CGEventCreate(null)` 的过期位置——否则点击落在屏幕左上角。物理落点与事件坐标统一为真实目标（含 Dock 区）：三层隐藏方案已从系统层压住 Dock/菜单栏箭头，采集层从源头去掉画面里的指针，无需再把物理落点钳回工作区规避 hover。

坐标系：Windows 被控端用 `GetSystemMetrics(SM_CXSCREEN/CYSCREEN)` 取主屏物理像素，与 `MOUSEEVENTF_ABSOLUTE` 的归一化坐标一致；125%/150% 缩放下不会因 Electron 返回的 DIP 尺寸而按比例偏移。macOS 的 `CGWarpMouseCursorPosition` 用逻辑点，不乘 `scaleFactor`；Linux XTest 用物理像素，按 `scaleFactor` 换算。

建连侧：ICE 静默 200ms / 最长 1200ms 结束收集；不配置公网 STUN（节点走局域网 HTTP 发现、公网走 IPv6 直连，两者靠 host 候选即可），避免 Docker/VMware 的 bridge100 虚拟网卡在私网/ULA 地址上 STUN binding 超时刷屏；候选池为 0 不预建。收集时过滤 loopback、link-local、ULA IPv6（`fda2:` 等）候选，只把物理网卡与公网地址发给对端，杜绝 ICE 选中虚拟网卡链路导致「视频通但控制失效」；过滤数量写进追踪日志。被控端收到请求即预热注入器并显示提示，不等系统选屏弹窗；心跳检测周期 200ms、超时 2000ms。

重连侧：每次新建 PeerConnection 递增会话代次，关闭时先解绑 `oniceconnectionstatechange` 等全部事件回调再关连接。`peer.close()` 触发的 `closed` 终态是异步投递的，若留着旧监听，事件会在新会话建连后才到达并无条件调用 `disconnectWatch/disconnectControlled`——表现就是「第一次控制能用，断开后再控制就失效」。代次校验与事件解绑双重拦截；关闭后清空 `pc/dc/dcMove`（或 `pc_/dc_/dcMove_`）引用，心跳与 `bye` 不再碰旧通道。`peerClose` 按 `side` 只停本侧码率自适应、只关闭本侧两条通道——关闭主控侧不再连带掐断同时存在的被控会话；异步收尾（`restore`/`unmaximize`）带代次校验且补 `catch` 兜底，迟到的清理不会把新会话刚预热的注入器销毁，异常也不会静默卡在「正在断开」。`playInput` 在注入器未就绪时自动重建（`start()`），只有重建失败才写限流日志「收到键鼠事件但注入器未就绪」，事件不再被静默丢弃。被控端 answer 发送失败时主进程推送 `disconnect-controlled` 让页面清理遮罩、注入器与码率定时器，不再卡在「正在被控制」导致第二次连接起不来。主控端 `monitorStart` 发现 video 元素已变（窗口重建/页面重挂）时先销毁旧采集器再重建，第二次控制不会把键鼠事件绑在已移除的旧 DOM 上。

全量审查关联修复：原生后端初始化失败后重试成功会清掉旧 `initError`，追踪面板不再永久误报「原生后端初始化失败」；Linux `XScreenSaverQueryInfo` 的 `info` 参数声明 `_Out_`，让 koffi 把函数填充的空闲毫秒拷回 JS——少了这个限定符 `idleMs` 恒为 0，UOS/Linux 被控端无法区分本地物理输入，接管时光标不能恢复；窗口重建（`showWindow` 无窗口分支）后重新 `logger.bindWindow()`，避免 logger 仍持有已销毁的旧窗口引用导致日志全部塞进 100 条缓冲、追踪面板停止刷新；RTC 信令 `req.on('error')` 与 POST 分支一致加 `headersSent` / `writableEnded` 保护，重复写响应头不会再抛未捕获异常崩掉主进程。

## 打包

```bash
npm run build:win      # Windows：nsis + zip
npm run build:mac      # macOS：dmg + zip
npm run build:linux    # Linux：deb(x64/arm64) + rpm + zip
npm run build:uos      # UOS：deb(x64/arm64)
```

macOS 交叉打 Linux 包时需设置镜像与本地工具集：

```bash
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
  ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
  LINUX_TOOLS_MAC_PATH=$HOME/Library/Caches/electron-builder/linux-tools-mac@1.0.0/toolset/linux-tools-mac \
  npm run build:uos
```

产物在 `dist/`。asar 内含全部 JS 模块，`koffi` 的三端预编译二进制在 `asar.unpacked` 中。

## 测试

单一测试入口 `test.js`，纯 Node 运行，无需 GUI、无需额外参数：

```bash
node test.js                           # 全部自动化断言（572 项）
node test.js cursor check              # 诊断光标后端是否可用
node test.js cursor watch 15           # 隐藏光标 15 秒供肉眼验证，到时自动恢复
node test.js cursor status             # 查询光标当前状态
node tools/verify-native-capture.js    # 真机验证原生无光标采集帧链路
```

自动化断言按模块分组，共 572 项：

- **A 参数解析**：`--key=value` / `--key value` / 无值开关 / 畸形参数
- **B 工具函数**：地址补协议头、`getMac()`
- **C 主进程日志**：分级落库、中文详情、Error 序列化、终端静默
- **D 渲染层日志**：`AppLog` 与 `pushLog` 共用链路、模块名中文化、刷新触发
- **E 数据库初始化**：多级目录创建、`db.json` 生成、默认字段
- **F 光标显隐**：`hide/show` 幂等、状态机、错误查询、异常兜底恢复；Windows 备份必须为独立副本（`CopyImage` flags=0，避免共享句柄失效导致恢复失败）、透明掩码全 0、操作错误可由 `getError()` 查询；`LASTINPUTINFO` 结构体注册早于 `GetLastInputInfo` 声明、用 8 字节 Buffer 传结构体指针（严格 koffi mock 复刻"未注册类型抛错"与"拒绝普通对象"两条硬规则）
- **F2 动态显隐**（mock win32 后端跑真实逻辑）：进入被控时本地正活动不隐藏、静止超阈值自动隐藏、本地移动立即显示、退出被控停定时器并恢复、停止后不再自动隐藏
- **F3 显隐边界与容错**（同步驱动轮询）：进入时已静止立即隐藏、`startAutoHide` 幂等不重复建定时器、800~3000ms 中间态保持不闪回、`GetLastInputInfo` 失败视为活动、单轮异常不中断轮询、`GetTickCount` 32 位回绕按无符号差值、未启动时停止安全、注入刷新时间戳后持续隐藏、进入被控瞬间本地刚活动也随首个注入立即隐藏、注入停止 600ms 后本地物理移动恢复显示、注入刷新系统空闲时间后抑制窗口过也不把"距上次注入的时间"误判为本地活动（光标不再 600~3000ms 自动冒出又隐藏）、本地物理输入晚于注入时刻仍能接管、`show()` 不清空 `lastInjectAt`、注入基准由系统时间戳反推且容差 60ms（注入后本地动鼠标立即接管）、轻微投递滞后下的本地物理输入立即显示、中间态持续隐藏（Dock 场景）、macOS 物理落点直达真实坐标不再钳制而点击事件坐标同步取 `lastPos`（含 Dock 点击照常命中、真实物理输入仍可接管）、注入前检测本地物理接管开启 3 秒窗口且窗口内 forceHide 不盖回隐藏、窗口到期本地静止后自动重新隐藏、断开再控制的新会话不继承旧注入抑制（本地正活动不再被误隐藏、静止后仍可重新隐藏）、心跳不刷新注入抑制；macOS mock 验证三层方案的引用计数语义（`hide` 调一次 `CGDisplayHideCursor`、`forceHide` 已隐藏时不重复累加、`show` 按计数回放 `CGDisplayShowCursor`）、未启动动态显隐时注入也能隐藏、`resync` 仅被控态生效
- **F4 Windows 恢复 OR 判定与三重兜底**：13/13 备份恢复成功但 `SPI_SETCURSORS` 写注册表失败不再误报（用户报错根因）；重载只广播 `SPIF_SENDCHANGE`、不写注册表（flags 不含 `SPIF_UPDATEINIFILE`），广播失败再用 flags=0 裸重载；备份失效且重载也失败时重建系统默认光标补齐失败项；仅三重全失败才报错且给出各阶段具体数量；上次失败后 `hidden=false` 仍会重试，成功后重复 `show()` 不广播变更
- **F4b Windows seed 探测重隐**：声明 `GetCursorInfo` 并注册 `CURSORINFO`，从偏移 8 读 8 字节 hCursor 作 seed；首次隐藏覆盖 13 种形态、seed 未变时 `hide()` 幂等不重建；源码断言 seed 变化判定排除读失败（hCursor=0）、未变按 minIntervalMs 限速、重建时新建 HCURSOR、替换失败 `DestroyCursor` 释放句柄
- **F4c Linux 惰性透明 cursor**：透明 cursor 改为 `ensureBlankCursor` 惰性创建，仅 XFixes 缺失的 fallback 分支调用，XFixes 可用时零 X 资源占用
- **F5 macOS HID 检测**：空闲检测参数固定为 HID 系统状态 + 任意事件，排除注入事件误判
- **F8 macOS 鼠标事件坐标**（mock koffi 跑真实后端）：`warp` 到目标点后，点击/抬起/滚轮事件坐标都取该目标位置，不读 `CGEventCreate(null)` 返回的过期事件位置，也不再钉死 `(0,0)`（mac→mac 点击落空的根因）
- **F9 macOS 定位失败可见**：`CGWarpMouseCursorPosition` 非 0 或抛错时写入 INPUT 日志（含辅助功能权限提示），连续失败只记一次不刷屏，且不阻断后续事件播放
- **F6 Linux 回退**：缺少 `libXss` 时空闲时间恒为 0，光标保持显示不卡隐藏态；XFixes 按状态边沿只 hide/show 一次、40ms 轮询不累加计数、不退回 root-only 方案
- **F6b Linux XFixes 缺失回退**：`libXfixes` 缺失时用 `XDefineCursor(root)` / `XUndefineCursor(root)` 兜底，后端仍可初始化并正常显隐
- **F10b koffi 报错文案兼容**：其他模块先注册同名结构时，`Duplicate type name` 与 `already defined` 两种报错都兼容，后端不因重复注册初始化失败
- **F7 注入基准**：IPC `monitorInput` 在事件播放后重隐光标并登记注入时刻，`forceHide()` 对抗目标应用把光标"复活"，`markInjectedAt()` 反推系统最后输入时刻并开启抑制窗口作为显隐基准
- **F11 结构体重复注册防护**（严格 koffi mock，同名 struct 重复定义即抛错）：macOS 后端销毁重建不再因 `CGPoint` 重复注册失败，进程内只注册一次；`defineStruct` 对 `LASTINPUTINFO` / `NSSize` / `CGRect` / `XScreenSaverInfo` 同样做进程级去重
- **G 被控端映射**：16bit 量化到像素、越界 clamp、无插值队列、单调序号去重防位置回退、鼠标按键/滚轮/键盘映射、未知键码忽略、三端共用滚轮方向换算（向下滚→负向、限幅、抖动过滤、非法值兜底）；Windows DPI 缩放按物理像素映射（后端 `GetSystemMetrics` 优先，无该接口时按 `scaleFactor` 回退）、macOS Retina 用逻辑点不乘 `scaleFactor`；跨通道乱序回归——高序号移动先到时可靠通道点击/键盘仍被播放，同时过期移动仍被丢弃
- **H 主控端归一化**：无黑边 / 上下黑边 / 左右黑边 / 边界 clamp、尾随节流只发末次坐标、滚轮/移动/键盘采集、修饰键掩码、重复键忽略、失焦 `releaseAll`、元数据重算；`mouseup` 挂在 window 上，视频外释放也能抬起，up 不带坐标避免跳到边缘，下一次按下前补发丢失的 up 防止按钮卡死
- **I 端到端闭环**：主控归一化输出直接喂给被控映射，六个场景像素精确命中
- **J WebRTC**：RTC 配置（无公网 STUN / 候选池 0）、心跳消息消费、握手宽限、`bye` 即时断开、防重入、ICE 收集与 200ms 静默 / 1200ms 兜底、虚拟网卡候选过滤（ULA/link-local/loopback 排除、物理网卡与公网候选保留、实时过滤不重置计时器、过滤数量写日志）、注入器预热早于选屏、双通道分流（点击/按键走可靠控制通道、移动/滚轮走不可靠通道、未就绪退回）、30fps 帧率限制、屏幕共享编码质量（`contentHint=detail`、20Mbps 上限 / 0 下限、`balanced` 均衡降级、不随降级策略下发冲突字段避免 Chromium 拒绝、参数被拒自动降级为仅码率且不再误报、接口缺失安全降级、下发成功写追踪日志）、接收端低延迟播放（远端视频轨道 `playoutDelayHint=0`、音频轨道不受影响、轨道仍正常绑定 video）、自适应码率（静止画面不误降、吞吐持续偏低自动降到 14Mbps、降码率写追踪日志、定时器可停止回收）、完整 `handleRemoteOffer` 链路采集约束与参数下发、数据通道 open 状态、断开时显式关闭模块持有的全部四条通道（不依赖标准不存在的 `peer.dataChannels`）、选屏失败统一清理被控状态、建连异常被捕获并清理、被控断开幂等保护、会话代次校验（旧 peer 延迟 `closed` 事件不误杀第二次会话）、关闭前解绑全部 peer 事件回调并清空模块引用（心跳/bye 不再碰旧通道）、offer/answer 异步回调异常兜底、注入器未就绪懒重建（F10：收到事件自动 `start`、就绪后复用、销毁后新一轮仍可重建）、注入器重建失败限流日志、异步 restore/unmaximize 代次校验
- **O 完整消息流**：采集对象 → DataChannel JSON 序列化 → 心跳过滤 → IPC 解析 → 注入落点全链路一致；跨序列化序号去重；断开时释放所有按住的键鼠
- **K IPC 装配**：关键处理器注册（含 `prepareInput/stopInput/monitorInput`）、`monitorInput` 注入后重设透明并登记系统时间戳基准、`copy-text` 走主进程系统剪贴板原样写入 PowerShell 指令且写入异常如实返回 false、`minimize` 启动动态显隐、`restore`/`stopInput` 兜底停止并恢复光标、被控关闭用 `finally` 保证恢复窗口与光标、节点增删改、追踪日志增删、配置读写
- **L 窗口控制**：`minimize/restore/maximize/unmaximize/showWindow/toggleWindow`、无窗口安全返回、托盘点击与 Dock 激活后调用 `cursor.resync()` 重设透明、无光标模块时安全跳过
- **M HTTP**：`sendGet/sendPutRtc/sendPostFile` 请求构造、分钟密钥、IPv6 方括号、非 200 拒绝（含文件上传真实时序）；服务端鉴权与路由分发
- **M2 文字发送真实端到端**：真实 `node:http` 服务端 + 真实 `sendT` handler，验证文字经 `sendGet` 到达服务端并落库、PowerShell 指令原文无损、无节点时给出明确提示
- **M3 文件传输双方日志真实端到端**：真实 HTTP 服务端 + 真实 `sendF` handler 传输临时文件，验证发送方开始/完成（含耗时）、接收方开始（含来源地址）/完成（含大小耗时）、按钮前缀原样保留、文件真实落盘、无节点提示
- **M4 大文件流式传输**：12MB 数据跨多 chunk 真实收发，验证流式接收字节完全一致（SHA256）、服务端 `requestTimeout=0` 不再回 408、接收完成日志大小正确、全程无失败；不再设固定 socket 超时，源码级断言 10 分钟停滞阈值 / 30 秒检查 / 看门狗 unref / data 与 drain 续期
- **M5 EPIPE 与提前失败恢复**：接收端写盘失败回传带真实原因的 500（客户端不再只看到 `write EPIPE`）、接收端记录失败日志、写盘异常不再产生未捕获 rejection；mock socket 断开验证 EPIPE 转「连接被对方中断」且文件流立即销毁停止写入
- **M6 上传进度看门狗**：真实 HTTP 收发 2MB 文件在进度续期下不误判超时、落盘字节完整；验证不再对 req 设固定 socket 超时
- **N 公网 IPv6**：本地/ULA/临时地址过滤，稳定公网地址优选
- **P 剪贴板真实行为**（vm 加载 index.html 真实函数）：复制去掉前缀后原样传主进程、IPC 成功不触发页面兜底、返回 false / 抛异常两条兜底路径、双通道都失败提示具体原因、API 缺失提示、发送端仅去首尾空白保留 PowerShell 指令内部格式、全空白不发送、preload `copyText` 经 `copy-text` 通道传原文
- **Q 全量审查关联残留**（mock + 源码断言）：初始化重试成功清旧错误、Linux `_Out_` 参数声明、窗口重建重新绑定 logger、answer 失败推送 `disconnect-controlled`、RTC 信令 error 防重复 writeHead、`peerClose` 按 side 停码率定时器与关闭通道、video 元素变化时重建采集器、观看侧关闭 catch 兜底
- **R 分层目录完整性**：22 个源码全部归入 `src/{core,main,main/ipc,control,rtc,renderer}` 且根目录只留 `test.js`、src 内相对 require 全部可解析（含跨层引用）、`core` 内部只用 `./` 同层引用且不反向依赖 `main/control/renderer/rtc`（单向依赖）、`package.json` main 与 `index.html` 三个脚本指向真实文件、窗口图标/preload/页面跨层路径可达、测试自身无旧根目录路径残留
- **S 传输与热路径性能**：对象输入在发送路径零解析只序列化一次、移动通道积压超 512KB 时跳过写入而控制通道不受限、通道写入异常按 3 秒限流、接收端 `jitterBufferTarget=0` 与轨道低延迟协同、编码器 `qualityLimitationReason=bandwidth` 单轮降档且降档后 8 秒冷却、远程丢包率纳入拥塞判断、Windows 扫描码与 macOS 落点坐标缓存复用、像素与归一化坐标复用对象、显示参数未变跳过物理像素重算、光标 hide/show 幂等且 seed 未变时 reassert 按间隔限速、Windows 空闲检测缓冲区复用、光标仅重试替换失败的形态
- **T 日志规范**：五类 scope 在两端日志模块统一映射、生产源码零 console 输出、启动过程与信令/编码等内部细节零残留、失败文案为面向使用者的中文口语
- **U 界面呈现**：低饱和统一色板与柔深全屏遮罩、观看端控制条默认透明不遮挡且静止自动收起、被控端玻璃提示卡片、日志级别圆点标识、图标全部内联 SVG、拖拽高亮跟随主题变量
- **V 被控端点击持续可用**：按键看门狗 8 秒超时自动释放残留按下态（含真实定时器行为验证）、抬起事件无门控兜住失焦复位、新方案无需延迟二次重隐与物理归位、断开直接恢复真实指针
- **W 任务栏/桌面点击与 Dock 透明化**：Windows 用 SendInput 绝对坐标做移动、按键独立落在当前光标位置（不再用锚点回拉，消除点击卡顿）、INPUT 缓冲与屏幕尺寸缓存复用；macOS 光标直接 warp 到真实目标（含 Dock）不再 clamp 回工作区、点击事件坐标取 lastPos、`resync` 登记注入时刻而非清零基准、抑制期内不把 Dock 点击误判为本地接管（含真实 warp 断言）
- **Y 原生无光标采集**：`showsCursor=false` 从源头关光标、helper 编译为可执行文件、stdout 跨 chunk 帧拼接、IPC Buffer 零拷贝、canvas captureStream 生成视频轨、失败回退 getDisplayMedia、断开时释放 blob URL 并回收 helper
- **X 断开即时感知与点击兜底**：禁用隐藏窗口的定时器节流、控制通道 onclose 立即触发统一断连、被控断开幂等只清理一次；新方案不再 park/延迟重隐，事件播放后单次重隐；Windows 按键不带 MOVE 标志、复用 INPUT 缓冲与屏幕尺寸缓存

测试通过 mock 加载项目真实模块，不修改产品代码、不产生持久化副作用，可放心在每次改动后重复运行。

> 自动化断言验证的是 API 调用与坐标数学闭环。macOS 三层隐藏是否肉眼级生效、Dock/菜单栏是否无箭头，需在真机把鼠标移入 Dock 区观察；`node test.js cursor watch 15` 可做基础隐藏观察，`node tools/verify-native-capture.js` 验证原生无光标采集帧链路。两端实际 WebRTC 传输延迟需双机联调确认。

## 日志

日志统一走 `src/core/logger.js`（主进程）与 `src/renderer/renderer-logger.js`（渲染层）。主进程与渲染层共用五类来源名，面板与数据库里看到的是同一套分类：

| 分类 | 涵盖内容 |
| --- | --- |
| 远程连接 | 建连、信令、屏幕采集、网络地址 |
| 键鼠控制 | 注入器状态、光标显隐、输入监听 |
| 文件传输 | 文字与文件的收发通道及进度 |
| 节点配置 | 节点增删改、保存目录、本机名称、通讯密钥 |
| 系统 | 程序生命周期与内部设施异常 |

模块内部仍用细粒度标识（`RTC` / `CONTROL` / `HTTP` / `NODE` …），由两个日志模块统一映射到上述五类；开发者无需在面板里分辨十几种来源名。

只记录使用者能据此判断状态或采取行动的信息：连接是否建立、文件收发进度与结果、键鼠控制开关、配置变更、以及需要处理的失败原因。启动过程、服务重启、编码参数设置、ICE/心跳细节等内部动作不再写日志。失败文案写成中文口语并给出排查方向，例如：

```text
[2026-11-30 10:12:03] [警告] [远程连接] 连接超时，对方可能不在线
[2026-11-30 10:12:41] [成功] [文件传输] 文件接收完成 [安装包.exe]（12.0 MB，耗时 830ms）
```

- 真相源：`<dbDir>/db.json` 的 `traces` 数组
- 查看入口：应用内"交互日志"面板
- 终端与 F12 控制台：不输出
- 测试第 T 段锁定日志规范：五类 scope、无控制台输出、内部细节零残留

## 界面呈现

界面用一套低饱和色板：主色 `#4F6FED`、成功 `#35A876`、警告 `#DE9A3E`、危险 `#E4605A`；全屏遮罩改用柔深渐变替代纯黑，避免切换时反差刺眼。所有图标为内联 SVG，跨系统显示一致。

- **观看端控制条**：顶部浮动胶囊，默认完全透明且不拦截鼠标事件；在画面内移动鼠标时淡入，静止 2.6 秒后自动收起，按 ESC 也可断开。断开按钮不再常驻右下角遮挡画面。
- **被控端提示**：居中毛玻璃卡片显示对方名称与断开入口，按钮使用柔和圆胶囊样式，不用高饱和红块。
- **追踪面板**：深色柔底，日志级别只用左侧圆点区分，正文统一浅色，避免整行高亮刺眼。
- **表单与卡片**：细描边、浅投影、克制的 hover 反馈；拖拽上传高亮色跟随主题变量。
- 测试第 U 段锁定界面规范：统一色板、控制条默认不遮挡、SVG 图标与主题变量引用。

## 目录结构

源码按职责分层到 `src/` 五个目录，根目录只保留入口页面、配置、文档与测试：

```text
src/core/                    通用基础设施（不依赖业务层，单向被上层引用）
  context.js                 共享上下文（app/win/db/args/ipv6/quitting/cursor）
  args.js                    命令行参数解析
  logger.js                  主进程分级日志（落库 + 推页面）
  db.js                      lowdb 数据持久化
  utils.js                   工具函数
  ip.js                      公网 IPv6 探测
src/main/                    主进程业务编排
  main.js                    入口与生命周期编排
  http.js                    HTTP 信令与文件传输
  message.js                 IPC 注册中心
  window-manager.js          窗口、托盘、屏幕捕获
  ipc/                       按职责拆分的 IPC 处理器
    index.js                 IPC 装配入口
    node-ipc.js              节点管理
    config-ipc.js            配置、文件选择、追踪日志
    transfer-ipc.js          文件传输
    rtc-ipc.js               RTC 信令
    system-ipc.js            窗口与键鼠控制
src/control/                 被控端键鼠（koffi FFI）
  input.js                   键鼠注入（Windows/macOS/Linux）
  cursor.js                  跨平台光标显隐与动态抑制
src/rtc/                     WebRTC 通信（渲染层脚本）
  webrtc.js                  PeerConnection / DataChannel / 心跳保活 / 自适应码率
src/renderer/                渲染层脚本
  monitor.js                 主控端键鼠采集与归一化
  renderer-logger.js         渲染层分级日志
  preload.js                 contextBridge 安全桥接
index.html                   页面与内联逻辑（加载 src/renderer 与 src/rtc 脚本）
icons/                       托盘与打包图标
package.json                 依赖与构建配置（main 指向 src/main/main.js）
README.md                    本文档
test.js                      统一测试入口（根目录，node test.js）
```

依赖关系单向：`core ← main / control / renderer`，`core` 内部只用 `./` 同层引用，不反向依赖任何业务层。

> 目录迁移后所有跨层 require 与运行时资源路径（图标、preload、页面）已在 `[R]` 组断言中逐项校验，避免路径断裂。

## 许可证

MIT
