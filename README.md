# MWFH

轻量远程控制与文件传输工具，基于 Electron，支持 Windows / macOS / Linux（含 UOS）。

## 功能

- 文字与文件传输（HTTP 信令，动态密钥鉴定）
- 远程观看对方屏幕（WebRTC）
- 远程键鼠控制（DataChannel 传 16bit 量化坐标，本地 koffi 同步注入）
- 被控时光标智能显隐：本地鼠标静止 3 秒自动隐藏，本地一动立即显示；远端控制端移动鼠标不会误触发显示，断开自动恢复
- 光标显隐与键鼠注入均基于 koffi FFI，无 C++ 编译产物
- 日志只落本地数据库与页面追踪面板，终端与开发者控制台均静默

## 环境要求

- Node.js 18+（含 npm）
- Windows 10+ / macOS 11+ / Linux X11 会话（UOS 需 X11，Wayland 下光标隐藏不可用）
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
4. **观看 / 控制**：在节点列表点"观看"或"控制"。控制模式下鼠标在观看画面内移动即映射到对方屏幕；点击的抬起监听挂在 window 上，鼠标移出画面再释放也能正确抬起，下一次按下前会补发丢失的抬起事件，不会出现「点一次之后全部失效」。
5. **被控**：对方发起连接后自动进入被控模式，窗口最小化；本机鼠标静止 3 秒后光标自动隐藏，本地一动鼠标立即显示（随时可接管），对方断开后恢复。远端一有键鼠注入就立即强制隐藏指针——macOS 会把注入事件当成用户输入自动显示光标，这里每次注入都重新调用 `CGDisplayHideCursor`，因此 Windows 控制 Mac 时本机指针不会再冒出来；注入停止 600ms 后恢复真实空闲检测，本地动鼠标即可接管。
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

传输侧：坐标量化为 `0..65535` 整数（`qx/qy`），1920 宽下每级 0.029px；移动采用尾随节流（默认约 83fps，窗口内只发末次坐标），每个事件带单调序号 `s` 防止乱序回退。DataChannel 拆为两条：**控制通道**（点击/按键/心跳/释放）`ordered:true` 可靠有序，必达且不乱序；**移动通道**（移动/滚轮）`ordered:false, maxRetransmits:0` 无序不可靠，过期包直接丢弃。移动通道未 open 时首个移动退回控制通道。切勿把 `ordered:true` 与 `maxRetransmits:0` 混用——丢包后有序通道队头阻塞，SCTP 缓冲堆积会导致点击失效与画面卡顿。屏幕采集限制 30fps 降低编码压力。画质与延迟：采集按 `width:3840 / height:2160` 请求原生 4K（不再把 4K/Retina 屏降采样到 2560×1440），编码 `contentHint=detail` 保文字细节、`maxBitrate=20Mbps` 为天花板、`minBitrate=0` 让弱网码率能下调、`degradationPreference=balanced` 弱网同时降分辨率与帧率（不再死守分辨率产生大帧堆积）。编码参数不与 `degradationPreference` 同时下发 `scaleResolutionDownBy` / `maxFramerate`——Chromium 会因此拒绝整组参数并报「视频编码参数未生效」；采集端已按 30fps 约束，这两个字段无需重复下发。完整参数仍被拒时自动降级为只下发码率，核心设置不受影响。接收端给远端视频轨道设 `playoutDelayHint=0`，抖动时直接丢帧而非缓冲积压。发送端每 2 秒读 `getStats` 的实测发送速率与 RTT：吞吐持续低于目标 70% 或 RTT 超过 200ms 就自动下调码率（最低 1.5Mbps），消除发送队列积压；带宽富余且 RTT 低于 100ms 再逐步升回 20Mbps。画面静止时编码输出本就很少，不会据此误判带宽不足。这样键鼠走 SCTP 小包始终跟手，画面延迟也稳定在亚秒级。参数生效写「屏幕编码已优化」，码率调整与浏览器拒绝都只写追踪面板，不打印 console/F12。

远端注入的 `mouse_event`/`keybd_event`（macOS `CGEventPost`、Linux XTest）会刷新系统"最后输入时间"，被动态显隐误判为本地活动导致光标冒出。注入前由 IPC 调用 `noteInjectedInput()`：被控模式下**只要有远端注入就立即隐藏光标**，600ms 抑制窗口内不信任系统空闲时间、强制保持隐藏；注入停止后恢复真实检测，本地用户动鼠标立即显示接管。`lastInjectAt` 是区分"注入刷新的系统时间戳"与"本地物理输入"的唯一基准，本地物理接管时 `show()` **绝不清除**它（清掉后每次注入都会被当成真实本地活动，光标再也隐藏不了，断开重连也不恢复）；只在进入/退出被控（`startAutoHide` / `stopAutoHide`）这两个会话边界重置。基准不能注入前用 `Date.now()` 记：事件尚未播放、系统时间戳还没刷新，记下的基准会让注入完成后的 idleMs 被误判为本地活动——表现为本地手动操作反而不显示指针、鼠标一离开 Dock 指针就冒出来。改为注入播放完成后由 `markInjectedAt()` 读 `idleMs` 反推系统实际记录的最后输入时刻，与 `effectiveIdleMs` 的 `now - ms` 同一时基，容差收敛到 300ms。macOS 的 Dock / 菜单栏属于系统 UI，鼠标经过时会自动显示光标，因此隐藏态在 800~3000ms 中间态也持续 `forceHide()`，离开 Dock 后不会一直露着；明确本地物理输入（idle<800ms）仍立即 `show()` 随时接管。这样即便进入被控瞬间本地刚动过鼠标（空闲时间很小），也不会把小值冻结成基准导致光标一直可见。macOS 的 `CGEventPost(HID)` 注入鼠标事件后会把光标自动显示，因此 `monitorInput` 在注入完成后再调用一次 `forceHide()`，连续注入期间始终隐藏，不再"只生效一小会"。注入后端重建时 `CGPoint` / `LASTINPUTINFO` / `XScreenSaverInfo` 等 koffi 结构体跨会话只注册一次，避免第二次控制因同名类型重复定义而报「键鼠注入后端初始化失败」。

macOS 的按钮/滚轮事件坐标取**当前光标真实位置**（`CGEventCreate` + `CGEventGetLocation`），不再固定传 `(0,0)`——否则光标虽已 warp 到目标点，点击却落在屏幕左上角，表现为"位置不对、点击完全失效"。Windows 的 `mouse_event` 本身不带坐标、跟随 `SetCursorPos` 后的光标，无此问题。

坐标系：Windows 被控端用 `GetSystemMetrics(SM_CXSCREEN/CYSCREEN)` 取主屏物理像素，与 `SetCursorPos` 的 DPI-aware 坐标一致；125%/150% 缩放下不会因 Electron 返回的 DIP 尺寸而按比例偏移。macOS 的 `CGWarpMouseCursorPosition` 用逻辑点，不乘 `scaleFactor`；Linux XTest 用物理像素，按 `scaleFactor` 换算。

建连侧：ICE 静默 200ms / 最长 1200ms 结束收集；不配置公网 STUN（节点走局域网 HTTP 发现、公网走 IPv6 直连，两者靠 host 候选即可），避免 Docker/VMware 的 bridge100 虚拟网卡在私网/ULA 地址上 STUN binding 超时刷屏；候选池为 0 不预建。收集时过滤 loopback、link-local、ULA IPv6（`fda2:` 等）候选，只把物理网卡与公网地址发给对端，杜绝 ICE 选中虚拟网卡链路导致「视频通但控制失效、鼠标不隐藏」；过滤数量写进追踪日志。被控端收到请求即预热注入器并显示提示，不等系统选屏弹窗；心跳检测周期 200ms、超时 2000ms。

重连侧：每次新建 PeerConnection 递增会话代次，关闭时先解绑 `oniceconnectionstatechange` 等全部事件回调再关连接。`peer.close()` 触发的 `closed` 终态是异步投递的，若留着旧监听，事件会在新会话建连后才到达并无条件调用 `disconnectWatch/disconnectControlled`——表现就是「第一次控制能用，断开后再控制就失效」。代次校验与事件解绑双重拦截；关闭后清空 `pc/dc/dcMove`（或 `pc_/dc_/dcMove_`）引用，心跳与 `bye` 不再碰旧通道。`peerClose` 的异步收尾（`restore`/`unmaximize`）也带代次校验，迟到的清理不会把新会话刚预热的注入器销毁。`playInput` 在注入器未就绪时自动重建（`start()`），只有重建失败才写限流日志「收到键鼠事件但注入器未就绪」，事件不再被静默丢弃。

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
node test.js                    # 全部自动化断言（388 项）
node test.js cursor check       # 诊断光标后端是否可用
node test.js cursor watch 15    # 隐藏光标 15 秒供肉眼验证，到时自动恢复
node test.js cursor status      # 查询光标当前状态
```

自动化断言按模块分组，共 388 项：

- **A 参数解析**：`--key=value` / `--key value` / 无值开关 / 畸形参数
- **B 工具函数**：地址补协议头、`getMac()`
- **C 主进程日志**：分级落库、中文详情、Error 序列化、终端静默
- **D 渲染层日志**：`AppLog` 与 `pushLog` 共用链路、模块名中文化、刷新触发
- **E 数据库初始化**：多级目录创建、`db.json` 生成、默认字段
- **F 光标显隐**：`hide/show` 幂等、状态机、错误查询、异常兜底恢复；Windows 备份必须为独立副本（`CopyImage` flags=0，避免共享句柄失效导致恢复失败）、透明掩码全 0、操作错误可由 `getError()` 查询；`LASTINPUTINFO` 结构体注册早于 `GetLastInputInfo` 声明、用 8 字节 Buffer 传结构体指针（严格 koffi mock 复刻"未注册类型抛错"与"拒绝普通对象"两条硬规则）
- **F2 动态显隐**（mock win32 后端跑真实逻辑）：进入被控时本地正活动不隐藏、静止超阈值自动隐藏、本地移动立即显示、退出被控停定时器并恢复、停止后不再自动隐藏
- **F3 显隐边界与容错**（同步驱动轮询）：进入时已静止立即隐藏、`startAutoHide` 幂等不重复建定时器、800~3000ms 中间态保持不闪回、`GetLastInputInfo` 失败视为活动、单轮异常不中断轮询、`GetTickCount` 32 位回绕按无符号差值、未启动时停止安全、注入刷新时间戳后持续隐藏、进入被控瞬间本地刚活动也随首个注入立即隐藏、注入停止 600ms 后本地物理移动恢复显示、注入刷新系统空闲时间后抑制窗口过也不把"距上次注入的时间"误判为本地活动（光标不再 600~3000ms 自动冒出又隐藏）、本地物理输入晚于注入时刻仍能接管、`show()` 不清空 `lastInjectAt`、注入基准由系统时间戳反推且容差 300ms、轻微投递滞后下的本地物理输入立即显示、中间态隐藏态持续重隐（Dock 场景）、本地接管后远端再次注入立即重新隐藏并静止保持、断开再控制的新会话不继承旧注入抑制（本地正活动不再被误隐藏、静止后仍可重新隐藏）、心跳不刷新注入抑制；macOS mock 验证 `forceHide` 与每次注入都真正调用 `CGDisplayHideCursor`（系统自动显示光标后不会被 `hidden` 幂等标志挡住）、未启动动态显隐时注入也能隐藏
- **F4 Windows 恢复 OR 判定与三重兜底**：13/13 备份恢复成功但 `SPI_SETCURSORS` 写注册表失败不再误报（用户报错根因）；重载只广播 `SPIF_SENDCHANGE`、不写注册表（flags 不含 `SPIF_UPDATEINIFILE`），广播失败再用 flags=0 裸重载；备份失效且重载也失败时重建系统默认光标补齐失败项；仅三重全失败才报错且给出各阶段具体数量；上次失败后 `hidden=false` 仍会重试，成功后重复 `show()` 不广播变更
- **F5 macOS HID 检测**：空闲检测参数固定为 HID 系统状态 + 任意事件，排除注入事件误判
- **F8 macOS 鼠标事件坐标**（mock koffi 跑真实后端）：`warp` 到目标点后，点击/抬起/滚轮事件坐标都取该目标位置，不读 `CGEventCreate(null)` 返回的过期事件位置，也不再钉死 `(0,0)`（mac→mac 点击落空的根因）
- **F9 macOS 定位失败可见**：`CGWarpMouseCursorPosition` 非 0 或抛错时写入 INPUT 日志（含辅助功能权限提示），连续失败只记一次不刷屏，且不阻断后续事件播放
- **F6 Linux 回退**：缺少 `libXss` 时空闲时间恒为 0，光标保持显示不卡隐藏态
- **F7 注入基准**：IPC `monitorInput` 在播放前先开抑制窗口、再播放输入事件，注入完成后 `forceHide()` 覆盖 CGEventPost 自动显示光标，并调用 `markInjectedAt()` 反推系统最后输入时刻作为显隐基准
- **F11 结构体重复注册防护**（严格 koffi mock，同名 struct 重复定义即抛错）：macOS 后端销毁重建不再因 `CGPoint` 重复注册失败，进程内只注册一次；光标后端 `defineStruct` 对 `LASTINPUTINFO` / `XScreenSaverInfo` 同样做进程级去重
- **G 被控端映射**：16bit 量化到像素、越界 clamp、无插值队列、单调序号去重防位置回退、鼠标按键/滚轮/键盘映射、未知键码忽略、三端共用滚轮方向换算（向下滚→负向、限幅、抖动过滤、非法值兜底）；Windows DPI 缩放按物理像素映射（后端 `GetSystemMetrics` 优先，无该接口时按 `scaleFactor` 回退）、macOS Retina 用逻辑点不乘 `scaleFactor`；跨通道乱序回归——高序号移动先到时可靠通道点击/键盘仍被播放，同时过期移动仍被丢弃
- **H 主控端归一化**：无黑边 / 上下黑边 / 左右黑边 / 边界 clamp、尾随节流只发末次坐标、滚轮/移动/键盘采集、修饰键掩码、重复键忽略、失焦 `releaseAll`、元数据重算；`mouseup` 挂在 window 上，视频外释放也能抬起，up 不带坐标避免跳到边缘，下一次按下前补发丢失的 up 防止按钮卡死
- **I 端到端闭环**：主控归一化输出直接喂给被控映射，六个场景像素精确命中
- **J WebRTC**：RTC 配置（无公网 STUN / 候选池 0）、心跳消息消费、握手宽限、`bye` 即时断开、防重入、ICE 收集与 200ms 静默 / 1200ms 兜底、虚拟网卡候选过滤（ULA/link-local/loopback 排除、物理网卡与公网候选保留、实时过滤不重置计时器、过滤数量写日志）、注入器预热早于选屏、双通道分流（点击/按键走可靠控制通道、移动/滚轮走不可靠通道、未就绪退回）、30fps 帧率限制、屏幕共享编码质量（`contentHint=detail`、20Mbps 上限 / 0 下限、`balanced` 均衡降级、不随降级策略下发冲突字段避免 Chromium 拒绝、参数被拒自动降级为仅码率且不再误报、接口缺失安全降级、下发成功写追踪日志）、接收端低延迟播放（远端视频轨道 `playoutDelayHint=0`、音频轨道不受影响、轨道仍正常绑定 video）、自适应码率（静止画面不误降、吞吐持续偏低自动降到 14Mbps、降码率写追踪日志、定时器可停止回收）、完整 `handleRemoteOffer` 链路采集约束与参数下发、数据通道 open 状态、断开时显式关闭模块持有的全部四条通道（不依赖标准不存在的 `peer.dataChannels`）、选屏失败统一清理被控状态、建连异常被捕获并清理、被控断开幂等保护、会话代次校验（旧 peer 延迟 `closed` 事件不误杀第二次会话）、关闭前解绑全部 peer 事件回调并清空模块引用（心跳/bye 不再碰旧通道）、offer/answer 异步回调异常兜底、注入器未就绪懒重建（F10：收到事件自动 `start`、就绪后复用、销毁后新一轮仍可重建）、注入器重建失败限流日志、异步 restore/unmaximize 代次校验
- **O 完整消息流**：采集对象 → DataChannel JSON 序列化 → 心跳过滤 → IPC 解析 → 注入落点全链路一致；跨序列化序号去重；断开时释放所有按住的键鼠
- **K IPC 装配**：关键处理器注册（含 `prepareInput/stopInput/monitorInput`）、`monitorInput` 注入前开抑制窗口、注入后强制重隐并登记系统时间戳基准、`copy-text` 走主进程系统剪贴板原样写入 PowerShell 指令且写入异常如实返回 false、`minimize` 启动动态显隐、`restore`/`stopInput` 兜底停止并恢复光标、被控关闭用 `finally` 保证恢复窗口与光标、节点增删改、追踪日志增删、配置读写
- **L 窗口控制**：`minimize/restore/maximize/unmaximize/showWindow/toggleWindow`、无窗口安全返回
- **M HTTP**：`sendGet/sendPutRtc/sendPostFile` 请求构造、分钟密钥、IPv6 方括号、非 200 拒绝（含文件上传真实时序）；服务端鉴权与路由分发
- **M2 文字发送真实端到端**：真实 `node:http` 服务端 + 真实 `sendT` handler，验证文字经 `sendGet` 到达服务端并落库、PowerShell 指令原文无损、无节点时给出明确提示
- **M3 文件传输双方日志真实端到端**：真实 HTTP 服务端 + 真实 `sendF` handler 传输临时文件，验证发送方开始/完成（含耗时）、接收方开始（含来源地址）/完成（含大小耗时）、按钮前缀原样保留、文件真实落盘、无节点提示
- **M4 大文件流式传输**：12MB 数据跨多 chunk 真实收发，验证流式接收字节完全一致（SHA256）、服务端 `requestTimeout=0` 不再回 408、接收完成日志大小正确、全程无失败；不再设固定 socket 超时，源码级断言 10 分钟停滞阈值 / 30 秒检查 / 看门狗 unref / data 与 drain 续期
- **M5 EPIPE 与提前失败恢复**：接收端写盘失败回传带真实原因的 500（客户端不再只看到 `write EPIPE`）、接收端记录失败日志、写盘异常不再产生未捕获 rejection；mock socket 断开验证 EPIPE 转「连接被对方中断」且文件流立即销毁停止写入
- **M6 上传进度看门狗**：真实 HTTP 收发 2MB 文件在进度续期下不误判超时、落盘字节完整；验证不再对 req 设固定 socket 超时
- **N 公网 IPv6**：本地/ULA/临时地址过滤，稳定公网地址优选
- **P 剪贴板真实行为**（vm 加载 index.html 真实函数）：复制去掉前缀后原样传主进程、IPC 成功不触发页面兜底、返回 false / 抛异常两条兜底路径、双通道都失败提示具体原因、API 缺失提示、发送端仅去首尾空白保留 PowerShell 指令内部格式、全空白不发送、preload `copyText` 经 `copy-text` 通道传原文

测试通过 mock 加载项目真实模块，不修改产品代码、不产生持久化副作用，可放心在每次改动后重复运行。

> 自动化断言验证的是 API 调用与坐标数学闭环。macOS `CGDisplayHideCursor` 是否肉眼级消失，需用 `node test.js cursor watch 15` 在真机确认；两端实际 WebRTC 传输延迟需双机联调确认。

## 日志

日志统一走 `logger.js`（主进程）与 `renderer-logger.js`（渲染层），分级为中文：

```text
[2026-11-26 23:25:33] [信息] 【主程序】 程序启动（平台=darwin，已打包=关）
```

- 真相源：`<dbDir>/db.json` 的 `traces` 数组
- 查看入口：应用内"追踪面板"
- 终端与 F12 控制台：不输出

## 目录结构

```text
main.js              入口与生命周期编排
context.js           共享上下文（app/win/db/args/ipv6/quitting）
args.js              命令行参数解析
logger.js            主进程分级日志（落库 + 推页面）
renderer-logger.js   渲染层分级日志
db.js                lowdb 数据持久化
http.js              HTTP 信令与文件传输
message.js           IPC 注册中心
ipc/                 按职责拆分的 IPC 处理器
  node-ipc.js         节点管理
  config-ipc.js       配置、文件选择、追踪日志
  transfer-ipc.js     文件传输
  rtc-ipc.js          RTC 信令
  system-ipc.js       窗口与键鼠控制
webrtc.js            PeerConnection / DataChannel / 心跳保活
monitor.js           主控端键鼠采集与归一化
input.js             被控端键鼠注入（koffi FFI）
cursor.js            koffi 跨平台光标显隐
window-manager.js    窗口、托盘、屏幕捕获
utils.js             工具函数
index.html           页面与内联逻辑
preload.js           contextBridge 安全桥接
test.js              统一测试入口
```

## 许可证

MIT
