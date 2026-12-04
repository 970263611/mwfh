# MWFH

轻量远程控制与文件传输工具，基于 Electron，支持 Windows / macOS / Linux（含 UOS）。

## 功能

- 文字与文件传输（HTTP 信令，动态密钥鉴定）
- 远程观看对方屏幕（WebRTC）
- 远程键鼠控制（DataChannel 传 16bit 量化坐标，本地 koffi 同步注入）
- 被控端光标随主控端同步移动并保持可见：三端用 `SendInput` / `CGWarpMouseCursorPosition` / `XTestFakeMotionEvent` 把物理光标定位到主控端鼠标位置
- 采集层从源头去掉光标：Windows GDI BitBlt、Linux X11 XGetImage、macOS ScreenCaptureKit `showsCursor=false`，主控端画面不出现第二个指针
- **画面低延迟链路**（三处优化，消除「画面慢一大拍」）：
  - 主窗口 `backgroundThrottling: false`：被控端接通后窗口最小化，Chromium 默认对后台窗口停 rAF、塌 `captureStream` 帧率，画面卡成个位数 fps；关闭节流后最小化期间采集/编码/发送与键鼠事件全部照常运转
- 键鼠注入与本地抓屏基于 koffi FFI，无 C++ 编译产物（macOS 采集 helper 为 Swift 编译产物）
- 系统设置弹窗新增两个行内开关（并排成两张卡片，toggle 即生效并持久化，不依赖「储存配置」按钮；极窄窗口自动折为单列）：
  - **开机自动启动**：Windows 写 HKCU Run 键（`app.setLoginItemSettings`，用户级免管理员）；macOS 走系统登录项（仅打包后的 app，dev 模式不注册）；Linux 手写 `~/.config/autostart/mwfh.desktop`。每次启动按 db 状态校正登录项路径，更新安装目录后自愈
  - **保持屏幕常亮**：`powerSaveBlocker('prevent-display-sleep')` 阻止熄屏、屏保、休眠与空闲自动锁屏（Windows `SetThreadExecutionState` / macOS `IOPMAssertion`）。只对空闲触发生效；安全软件或用户主动调 `LockWorkStation`、强制关机属系统行为，无法拦截。启动按 db 状态恢复，`before-quit` 释放电源请求
- 清空日志与删除节点的确认改为风格化弹窗（`showConfirm`/`settleConfirm`），替代原生 `confirm()`，Windows 上与整体 UI 一致
- **观看控制条可手动收起**：控制条挡住远端画面顶部内容时点「收起」完全隐藏，之后鼠标移动一律不再唤出；连接质量徽标独立常驻画面左上角，收起期间仍能看到网速。点徽标展开并固定控制条（不再被静止定时器收起），再点徽标收起。断开观看时状态自动复位
- **Windows 提权下文件拖放**：应用以管理员权限运行（为点击系统级菜单）时，Explorer 是中等完整性级别，拖放消息被 UIPI 拦截、Electron 的 OLE 拖放也收不到。为此在 `uploadDom` 上叠加一个原生 HWND，`DragAcceptFiles` 走传统 `WM_DROPFILES` 路径，并对该窗口单独放行 `WM_DROPFILES`/`WM_COPYGLOBALDATA`；取回的 Unicode 路径经 IPC 转成页面的 `file-drop` 事件。窗口用颜色键透明（整体 alpha 保持 255）、不激活、不进任务栏；主窗口在前台或鼠标进入上传区时置顶，避免拖放期间被 Electron 窗口盖住；弹窗关闭时自动收起。页面每秒兜底上报上传区坐标，主进程按 `DROP` 分类留痕窗口启停、坐标对齐、消息过滤结果与收到的文件路径，追踪面板可直接排查。非 Windows 或原生初始化失败时静默降级回前端标准拖放
- **会话剪贴板互通**：远控会话期间两端 1.5 秒轮询本地剪贴板，变化即经控制通道 `{t:'clip'}` 同步——主控端复制、被控端粘贴直接可用，反向亦然。收发两侧按内容去重防回环；读写走主进程 `clipboard` IPC，`file://` 页面不受 `navigator.clipboard` 安全上下文限制；单次同步上限 1MB 文本，会话断开自动停止
- **连接质量实时徽标**：观看控制条常驻徽标，每 2 秒从 `getStats` 接收侧差分出 RTT、丢包率、码率、帧率；RTT>150ms、丢包>2% 或码率<1.5Mbps 时标黄提示。answer 落地开始采样，断开即停并清空
- **日志单一出口 + 去重**：渲染层日志经 `addTrace` 转交主进程 `logger.writeTrace`，与主进程日志共用 `persistDb` + `trace-show` 一条链路——写库一次、推送一次；同秒同来源同正文的日志走 200 条滑窗去重，重复事件不再入库也不重复推送；渲染层不再自行 `renderLog`，由 `trace-show` 回调合并一帧内多条日志只重绘一次，杜绝条目重复与列表抖动
- **设置弹窗响应式**：限高 `calc(100vh - 40px)` 可滚动窄屏铺满宽度，768px 下压内边距、表单行与按钮 flex-wrap 自适应，580px 矮屏进一步压缩间距，底部按钮始终可滚动到
- **会话操作留痕**：主控端统计发送的点击/按键/滚轮，被控端注入器统计实际注入量；断开时两端各写一条留痕日志入 traces——会话起点、时长、点击数、按键数、滚轮数。被控端注入器销毁前快照，断开流程先 `stopInput` 再取数也能读到
- 日志只落本地数据库与页面追踪面板，终端与开发者控制台均静默

## 环境要求

- Node.js 18+（含 npm）
- Windows 10+ / macOS 11+ / Linux X11 会话（UOS 需 X11）；macOS 原生无光标采集需 14+ 且授予屏幕录制权限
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
4. **观看 / 控制**：在节点列表点"观看"或"控制"。控制模式下鼠标在观看画面内移动即映射到对方屏幕；点击的抬起监听挂在 window 上，鼠标移出画面再释放也能正确抬起，下一次按下前会补发丢失的抬起事件。抬起事件携带最后有效画面坐标，被控端靠可靠 move 事件维护位置，按键本身不插定位。抬起事件不以「本次是否按下」为门槛——窗口失焦会清空按下集合，若此时吞掉抬起，被控端会残留按下态导致后续点击全部失效；多发一次抬起是幂等的，能顺带复位。被控端另有按键看门狗：任何按键/按钮按下超过 8 秒未抬起就自动释放全部，即便抬起事件在通道重建时丢失，系统左键也不会卡死。
5. **被控**：对方发起连接后自动进入被控模式，收到 offer 即预热注入器并显示被控提示，采集就绪后窗口最小化。主控端鼠标移动经归一化坐标映射到被控端，被控端用系统 API 定位物理光标——箭头随之同步移动并保持可见。三端采集层均从源头去掉光标（Windows GDI BitBlt、Linux X11 XGetImage、macOS ScreenCaptureKit `showsCursor=false`），因此主控端画面里只有自己的本地箭头，不会与被控端箭头重叠。对方断开后注入器销毁、窗口恢复。
6. **传文字**：在输入框粘贴内容点"发送文字"，接收端在追踪面板点"复制"取原文。PowerShell 指令含反斜杠、引号、`$`、换行均原样传输；复制走主进程系统剪贴板，`file://` 页面下不会因浏览器安全策略报错。
7. **传文件**：选中文件发送到节点，接收路径可在设置里改（留空用系统下载目录）。支持几百兆大文件——接收端流式落盘不占内存，已关闭服务端 5 分钟请求超时（不再报 408）；上传改用进度看门狗——每 30 秒检查一次，只要在持续收发字节就永不超时，只有连续 10 分钟零进度才判「文件上传超时（已发送大小）」，不再因 TCP 背压/写盘等待被固定 socket 空闲超时误杀。发送方在追踪面板记录「开始发送文件」「文件发送完成」（含大小与耗时），接收方记录「开始接收文件」（含来源地址）「文件接收完成」（含大小与耗时），双方进度一目了然。接收端落盘失败会回传带真实原因的 500，发送端收到响应立即停止推送文件体，不会再出现裸 `write EPIPE`；连接意外中断时提示「连接被对方中断」。

画面按 `object-fit: contain` 等比显示，黑边区域不产生坐标，鼠标移到画面有效区即可精确映射。

### 键鼠注入后端

项目用 `koffi` 直接调系统 API，不再依赖 nut.js / libnut 原生 addon：

| 平台 | 鼠标定位 | 按键与滚轮 |
|---|---|---|
| Windows | `SendInput` + `MOUSEEVENTF_ABSOLUTE` | `SendInput` 按键 / `keybd_event` |
| macOS | `CGWarpMouseCursorPosition` | `CGEventCreateMouseEvent` / `CGEventPost` |
| Linux | `libXtst!XTestFakeMotionEvent` | `XTestFakeButtonEvent` / `XTestFakeKeyEvent` |

对比 nut.js：无需随包携带三端 libnut 预编译二进制（Electron 42 ABI 易踩坑），注入为同步 syscall，无 Promise 排队；鼠标移动从采集到注入只有一次浮点乘法。

传输侧：坐标量化为 `0..65535` 整数（`qx/qy`），1920 宽下每级 0.029px；移动采用尾随节流（默认约 83fps，窗口内只发末次坐标），每个事件带单调序号 `s` 防止乱序回退。重放热路径复用归一化坐标、量化像素与 macOS 最近落点对象，Windows 扫描码按虚拟键缓存，显示参数未变化时跳过物理像素重算。DataChannel 拆为两条：**控制通道**（点击/按键/心跳/释放）`ordered:true` 可靠有序，必达且不乱序；**移动通道**（move/wheel 与心跳探测）`ordered:false, maxRetransmits:0`，过期即丢。move/wheel 走移动通道：83fps 的移动洪流与点击共用一条有序可靠流时，弱网下 SCTP 队头阻塞会把点击的 up 拖后数秒（实测 down 与 up 注入相隔 9 秒，表现为点击卡死）；move 丢失无害——下一条 12ms 后即到，且 down/up 自带坐标在注入端重新定位，点击落点不依赖 move 是否送达。移动通道未 open 时 move 暂走控制通道，只影响流畅度。切勿把 `ordered:true` 与 `maxRetransmits:0` 混用——丢包后有序通道队头阻塞，SCTP 缓冲堆积会导致点击失效与画面卡顿。被控端窗口最小化后 Chromium 会节流隐藏页面的定时器，心跳轮询（500ms 检测 / 10 秒超时，握手宽限 15 秒）被拖慢，对方断开后本机感知不到：启动时关闭后台定时器节流与渲染器后台化，心跳同时走控制与移动两条通道，ICE 瞬时断开复查宽限 15 秒，并在控制通道 `onclose` 时立即触发统一断连，不依赖轮询；通道 `error` 事件在 Chromium 中常无 `message` 字段，按关联错误与事件类型输出可读原因并同样走统一断连，日志不再出现 undefined；被控断开用遮罩状态做幂等，`bye`、心跳超时、通道关闭、通道出错多路触发只清理一次。屏幕采集限制 30fps 降低编码压力。画质与延迟：采集按 `width:3840 / height:2160` 请求原生 4K（不再把 4K/Retina 屏降采样到 2560×1440），编码 `contentHint=detail` 保文字细节、`maxBitrate=20Mbps` 为天花板、`minBitrate=0` 让弱网码率能下调、`degradationPreference=balanced` 弱网同时降分辨率与帧率（不再死守分辨率产生大帧堆积）。编码参数不与 `degradationPreference` 同时下发 `scaleResolutionDownBy` / `maxFramerate`，采集端已按 30fps 约束，这两个字段无需重复下发。下发前按白名单重建参数对象，剔除 `getParameters()` 带回的 `ssrc` / `rid` / `transactionId` 等只读字段——原样回传会触发 Chromium 的 `Read-only field modified in setParameters()`，码率与降级策略全部写不进去；自适应降档共用同一白名单，避免「日志显示降档、码率实际没变」。完整参数仍被拒时自动降级为只下发码率，核心设置不受影响。文字为小请求，10 秒未响应即放弃该节点，失败日志写明等待时长并区分超时（对方在线状态与地址端口）和 403（通讯密钥）两类排查方向，不影响其他节点广播。接收端同时把远端视频轨道的 `playoutDelayHint` 与 Chromium 接收器的 `jitterBufferTarget` 设为 0，抖动时直接取最新帧而不缓冲积压。发送端每 2 秒读 `getStats`：除实测发送速率与 RTT 外，还取编码器的 `qualityLimitationReason=bandwidth` 与远程丢包率 `fractionLost` 作为拥塞信号——编码器明确报告带宽受限时单轮降档，其余信号累计两轮；带宽估计 `availableOutgoingBitrate` 用于判断升回时机，降档后留 8 秒冷却避免码率在临界点震荡，下限 1.5Mbps。画面静止时编码输出本就很少，不会据此误判带宽不足。发送热路径对对象输入只序列化一次（move/wheel 分流到移动通道后，控制通道待发字节超过 512KB 时丢弃积压移动而控制消息保持送达），通道写入异常按 3 秒限流。主控端点击/按键事件携带发送时间戳 `ts`，被控端注入日志输出端到端延迟；注入调用超过 50ms 记「注入阻塞」，用于区分网络拖后与注入 API 被系统输入队列挂住。这样键鼠走 SCTP 小包始终跟手，画面延迟稳定在亚秒级。编码参数写入成功不记日志，码率调整与浏览器拒绝只写追踪面板，不打印 console/F12。

Windows 抓屏平时用 GDI `SRCCOPY`（不含光标，源头无光标）；系统右键/托盘菜单与 tooltip 属于 layered window，按 GDI 规则不被 `SRCCOPY` 抓取，主控端会停在菜单弹出前的画面、后续点击都打在看不见的菜单上。抓屏每帧用 `FindWindowA('#32768')` + `IsWindowVisible` 探测可见菜单，仅在菜单态叠加 `CAPTUREBLT` 把菜单抓进画面，菜单关闭即恢复纯 `SRCCOPY`。

Windows 流式移动用 `SetCursorPos` 定位（失败限流写日志）；**按下走 `clickAt` 原子批次**：一次 `SendInput` 投递 `MOVE|ABSOLUTE(归一化落点) + DOWN` 两条 INPUT，位置随事件携带，不依赖 `SetCursorPos` 是否成功或因位置未变而 no-op——与真实鼠标的移动→点击序列一致，桌面图标、菜单项（如右键菜单的"刷新"）、任务栏、托盘的命中不再受光标残留状态影响。抬起是纯 UP 事件。另有系统按键残留看门狗：`GetAsyncKeyState` 每秒对比系统真实按键态与注入器预期态，发现「系统按下但无对应预期」的残留（历史左键卡死根因）连续两次即自动释放全部按键并写日志，卡死从用户感知变成 2 秒内自愈留痕。坐标从 0..65535 量化映射到物理像素（GetSystemMetrics），主控端 minDelta 会过滤微动，按下前补一次定位保证落点精确；抬起是纯事件不插 MOVE，避免重新 hit-test 把 LEFTUP 投到不同窗口。批量、抖动、窗口激活也已移除——`SetForegroundWindow`/`AttachThreadInput` 是同步 FFI，阻塞主进程会拖慢心跳触发自动断连。注入失败时保留 pressedButtons/pressedAt 不清除，让 8 秒看门狗重试释放，避免系统层残留按下态永久卡死；重试成功后再清空状态。INPUT 缓冲与 `GetSystemMetrics` 结果在会话内复用；`x64` 下 dwExtraInfo 写在 union+24。

**注入拒绝诊断（UIPI）**：Windows 不允许普通权限进程在前台为提权窗口（UAC/任务管理器/系统级菜单等）期间注入输入——`SetCursorPos` 返回 FALSE、`SendInput` 被静默丢弃，表现为「桌面图标/右键菜单/系统级菜单左键点不了、右键后全卡死」，而日志只见事件到达不见注入结果。为此后端在每次 `SetCursorPos`/`SendInput`（单条与批次）失败时立即读取 `GetLastError`，并枚举前台窗口 PID 与其提权状态（`OpenProcessToken`+`TokenElevation`），拼成诊断串；`down/up` 注入失败写 warn 留痕（`按下注入被拒绝/抬起注入被拒绝：errno=5，前台 pid=xxxx 提权`）。启动就绪日志标明本进程提权状态，普通权限时直接提示以管理员重启被控端——被控端提权后前台提权窗口不再拦截注入，与 TeamViewer/AnyDesk 服务模式同一架构。

**登录/锁屏安全桌面**：Winlogon 桌面与普通桌面相互隔离，管理员进程的线程附加在 Default 桌面，`keybd_event`/`SendInput` 全部投到 Default，登录界面密码框一个字符都收不到——表现是普通桌面一切正常、唯独登录页输入失效。启动时主进程从当前会话的 `winlogon.exe` 复制 SYSTEM primary token（`SeDebugPrivilege` + `DuplicateTokenEx`），用 `CreateProcessAsUserW` 拉起 `src/win/secure-input-helper.js`；helper 以 SYSTEM 身份对每条事件 `OpenInputDesktop` + `SetThreadDesktop`，注入才真正落到当前接收输入的桌面（登录/锁屏切换时桌面名变化也能跟上）。事件经命名管道 `\\.\pipe\mwfh-secure-input-<pid>` 从主进程转发（`src/win/secure-input-bridge.js`），VK/扫描码/标志位已由 `input.js` 换算好，helper 不解释按键语义，只负责切桌面与调 Win32 注入。未提权、找不到 winlogon、原生调用失败等任何异常一律静默降级回本进程注入，不影响普通桌面控制；helper 30 秒连不上管道即自杀，避免残留 SYSTEM 进程。`Ctrl+Alt+Del` 属于系统保留的 SAS 序列，`SendInput` 无法注入，仍需物理按键——这是 Windows 的安全设计，非本工具缺陷。

双击用浏览器原生 `mousedown.detail` 作为系统级信号，不靠网络到达时间或落点距离猜测：主控端把 detail（单击 1、双击第二下 2）随 down/up 透传。macOS 后端对每个鼠标事件 setField `kCGMouseEventClickState=detail`（clickState 是系统判双击的直接字段，缺失时每次按下都被当第一次点击，双击必然失效）。Windows 双击混合判定：系统按「两次 DOWN 时间差 < `GetDoubleClickTime()`（启动时实测并写日志）+ 位置差 < 容差」判双击。move 分流后到达间隔通常几十~二百 ms，远小于阈值——此时 time 传 0 由系统填真实单调时刻，事件序列与真人双击完全一致；只有网络把到达间隔拖过「阈值-60ms」时才回溯 `MOUSEINPUT.time`（即 `MSG.time`）到第一下 +60ms/下，强制命中。位置吸附回第一下锚点；up 恒为真实时刻（up 时间对双击判定无作用），全序列单调。注入日志输出每次连击的「间隔/阈值/真实或回溯」，端到端延迟同时输出原始值与净值（减去会话最小值，消除两机时钟偏差）。该字段只回溯时间戳、不延迟投递，也不阻塞主线程。无 detail 的旧事件格式仍走原来的即时 pure down/up。Linux 只做落点吸附。看门狗与销毁时清理锚点与时间戳状态，断连不补发迟到的单击。`contextmenu` 拦截挂在 window 而非仅视频元素，避免黑边/工具栏处的浏览器原生菜单抢焦点触发 `handleBlur → releaseAll`。

建连侧：ICE 静默 200ms / 最长 1200ms 结束收集；不配置公网 STUN（节点走局域网 HTTP 发现、公网走 IPv6 直连，两者靠 host 候选即可），避免 Docker/VMware 的 bridge100 虚拟网卡在私网/ULA 地址上 STUN binding 超时刷屏；候选池为 0 不预建。收集时过滤 loopback、link-local、ULA IPv6（`fda2:` 等）候选，只把物理网卡与公网地址发给对端，杜绝 ICE 选中虚拟网卡链路导致「视频通但控制失效」；过滤数量写进追踪日志。被控端收到请求即预热注入器并显示提示，不等系统选屏弹窗；心跳检测周期 500ms、超时 10 秒、握手宽限 15 秒，控制与移动通道同时发送。

重连侧：每次新建 PeerConnection 递增会话代次，关闭时先解绑 `oniceconnectionstatechange` 等全部事件回调再关连接。`peer.close()` 触发的 `closed` 终态是异步投递的，若留着旧监听，事件会在新会话建连后才到达并无条件调用 `disconnectWatch/disconnectControlled`——表现就是「第一次控制能用，断开后再控制就失效」。代次校验与事件解绑双重拦截；关闭后清空 `pc/dc/dcMove`（或 `pc_/dc_/dcMove_`）引用，心跳与 `bye` 不再碰旧通道。`peerClose` 按 `side` 只停本侧码率自适应、只关闭本侧两条通道——关闭主控侧不再连带掐断同时存在的被控会话；异步收尾（`restore`/`unmaximize`）带代次校验且补 `catch` 兜底，迟到的清理不会把新会话刚预热的注入器销毁，异常也不会静默卡在「正在断开」。`playInput` 在注入器未就绪时自动重建（`start()`），只有重建失败才写限流日志「收到键鼠事件但注入器未就绪」，事件不再被静默丢弃。被控端 answer 发送失败时主进程推送 `disconnect-controlled` 让页面清理遮罩、注入器与码率定时器，不再卡在「正在被控制」导致第二次连接起不来。主控端 `monitorStart` 发现 video 元素已变（窗口重建/页面重挂）时先销毁旧采集器再重建，第二次控制不会把键鼠事件绑在已移除的旧 DOM 上。

全量审查关联修复：原生后端初始化失败后重试成功会清掉旧 `initError`，追踪面板不再永久误报「原生后端初始化失败」；窗口重建（`showWindow` 无窗口分支）后重新 `logger.bindWindow()`，避免 logger 仍持有已销毁的旧窗口引用导致日志全部塞进 100 条缓冲、追踪面板停止刷新；RTC 信令 `req.on('error')` 与 POST 分支一致加 `headersSent` / `writableEnded` 保护，重复写响应头不会再抛未捕获异常崩掉主进程。

## 打包

```bash
npm run build:win      # Windows：nsis + zip（exe 清单 requiredAdministrator，双击自动弹 UAC）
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
node test.js                           # 全部自动化断言（430 项）
node tools/verify-native-capture.js    # 真机验证原生无光标采集帧链路
```

自动化断言按模块分组，共 430 项：

- **A 参数解析**：`--key=value` / `--key value` / 无值开关 / 畸形参数
- **B 工具函数**：地址补协议头、`getMac()`
- **C 主进程日志**：分级落库、中文详情、Error 序列化、终端静默
- **D 渲染层日志**：`AppLog` 与 `pushLog` 共用链路、模块名中文化、刷新触发
- **E 数据库初始化**：多级目录创建、`db.json` 生成、默认字段
- **G 被控端映射**：16bit 量化到像素、越界 clamp、无插值队列、单调序号去重防位置回退、鼠标按键/滚轮/键盘映射、未知键码忽略、三端共用滚轮方向换算（向下滚→负向、限幅、抖动过滤、非法值兜底）；Windows DPI 缩放按物理像素映射（后端 `GetSystemMetrics` 优先，无该接口时按 `scaleFactor` 回退）、macOS Retina 用逻辑点不乘 `scaleFactor`；跨通道乱序回归——高序号移动先到时可靠通道点击/键盘仍被播放，同时过期移动仍被丢弃
- **H 主控端归一化**：无黑边 / 上下黑边 / 左右黑边 / 边界 clamp、尾随节流只发末次坐标、滚轮/移动/键盘采集、修饰键掩码、重复键忽略、失焦 `releaseAll`、元数据重算；`mouseup` 挂在 window 上，视频外释放也能抬起，up 携带最后有效坐标、视频外释放沿用缓存不跳边缘，下一次按下前补发丢失的 up 防止按钮卡死
- **I 端到端闭环**：主控归一化输出直接喂给被控映射，六个场景像素精确命中
- **J WebRTC**：RTC 配置（无公网 STUN / 候选池 0）、心跳消息消费、10 秒超时与 15 秒握手宽限、双通道发送、ICE 瞬时断开 15 秒宽限、`bye` 即时断开、防重入、ICE 收集与 200ms 静默 / 1200ms 兜底、虚拟网卡候选过滤（ULA/link-local/loopback 排除、物理网卡与公网候选保留、实时过滤不重置计时器、过滤数量写日志）、注入器预热早于选屏、键鼠事件按类型分流（move/wheel 走不可靠移动通道、点击/键盘/心跳走可靠控制通道，移动通道未就绪时 move 回退控制通道，控制通道未就绪时一律丢弃）、30fps 帧率限制、屏幕共享编码质量（`contentHint=detail`、20Mbps 上限 / 0 下限、`balanced` 均衡降级、不随降级策略下发冲突字段避免 Chromium 拒绝、参数被拒自动降级为仅码率且不再误报、接口缺失安全降级、下发成功写追踪日志）、接收端低延迟播放（远端视频轨道 `playoutDelayHint=0`、音频轨道不受影响、轨道仍正常绑定 video）、自适应码率（静止画面不误降、吞吐持续偏低自动降到 14Mbps、降码率写追踪日志、定时器可停止回收）、完整 `handleRemoteOffer` 链路采集约束与参数下发、数据通道 open 状态、断开时显式关闭模块持有的全部四条通道（不依赖标准不存在的 `peer.dataChannels`）、选屏失败统一清理被控状态、建连异常被捕获并清理、被控断开幂等保护、会话代次校验（旧 peer 延迟 `closed` 事件不误杀第二次会话）、关闭前解绑全部 peer 事件回调并清空模块引用（心跳/bye 不再碰旧通道）、offer/answer 异步回调异常兜底、注入器未就绪懒重建（F10：收到事件自动 `start`、就绪后复用、销毁后新一轮仍可重建）、注入器重建失败限流日志、异步 restore/unmaximize 代次校验
- **O 完整消息流**：采集对象 → DataChannel JSON 序列化 → 心跳过滤 → IPC 解析 → 注入落点全链路一致；跨序列化序号去重；断开时释放所有按住的键鼠
- **K IPC 装配**：关键处理器注册（含 `prepareInput/stopInput/monitorInput`）、`monitorInput` 直接播放注入事件、`copy-text` 走主进程系统剪贴板原样写入 PowerShell 指令且写入异常如实返回 false、`minimize` 启动注入器、`restore`/`stopInput` 兜底销毁注入器、被控关闭用 `finally` 保证恢复窗口、节点增删改、追踪日志增删、配置读写
- **L 窗口控制**：`minimize/restore/maximize/unmaximize/showWindow/toggleWindow`、无窗口安全返回、托盘点击切换窗口显隐
- **M HTTP**：`sendGet/sendPutRtc/sendPostFile` 请求构造、分钟密钥、IPv6 方括号、非 200 拒绝（含文件上传真实时序）；服务端鉴权与路由分发
- **M2 文字发送真实端到端**：真实 `node:http` 服务端 + 真实 `sendT` handler，验证文字经 `sendGet` 到达服务端并落库、PowerShell 指令原文无损、无节点时给出明确提示
- **M3 文件传输双方日志真实端到端**：真实 HTTP 服务端 + 真实 `sendF` handler 传输临时文件，验证发送方开始/完成（含耗时）、接收方开始（含来源地址）/完成（含大小耗时）、按钮前缀原样保留、文件真实落盘、无节点提示
- **M4 大文件流式传输**：12MB 数据跨多 chunk 真实收发，验证流式接收字节完全一致（SHA256）、服务端 `requestTimeout=0` 不再回 408、接收完成日志大小正确、全程无失败；不再设固定 socket 超时，源码级断言 10 分钟停滞阈值 / 30 秒检查 / 看门狗 unref / data 与 drain 续期
- **M5 EPIPE 与提前失败恢复**：接收端写盘失败回传带真实原因的 500（客户端不再只看到 `write EPIPE`）、接收端记录失败日志、写盘异常不再产生未捕获 rejection；mock socket 断开验证 EPIPE 转「连接被对方中断」且文件流立即销毁停止写入
- **M6 上传进度看门狗**：真实 HTTP 收发 2MB 文件在进度续期下不误判超时、落盘字节完整；验证不再对 req 设固定 socket 超时
- **N 公网 IPv6**：本地/ULA/临时地址过滤，稳定公网地址优选
- **P 剪贴板真实行为**（vm 加载 index.html 真实函数）：复制去掉前缀后原样传主进程、IPC 成功不触发页面兜底、返回 false / 抛异常两条兜底路径、双通道都失败提示具体原因、API 缺失提示、发送端仅去首尾空白保留 PowerShell 指令内部格式、全空白不发送、preload `copyText` 经 `copy-text` 通道传原文
- **Q 全量审查关联残留**（mock + 源码断言）：窗口重建重新绑定 logger、answer 失败推送 `disconnect-controlled`、RTC 信令 error 防重复 writeHead、`peerClose` 按 side 停码率定时器与关闭通道、video 元素变化时重建采集器、观看侧关闭 catch 兜底
- **R 分层目录完整性**：全部源码归入 `src/{core,main,main/ipc,control,rtc,renderer}` 且根目录只留 `test.js`、src 内相对 require 全部可解析（含跨层引用）、`core` 内部只用 `./` 同层引用且不反向依赖 `main/control/renderer/rtc`（单向依赖）、`package.json` main 与 `index.html` 三个脚本指向真实文件、窗口图标/preload/页面跨层路径可达、测试自身无旧根目录路径残留
- **S 传输与热路径性能**：可靠通道积压超 512KB 时按消息类型只丢弃过期 move/wheel、按键与心跳继续送达、通道写入异常按 3 秒限流、接收端 `jitterBufferTarget=0` 与轨道低延迟协同、编码器 `qualityLimitationReason=bandwidth` 单轮降档且降档后 8 秒冷却、远程丢包率纳入拥塞判断、Windows 扫描码与 macOS 落点坐标缓存复用、像素与归一化坐标复用对象、显示参数未变跳过物理像素重算、三端采集按 fps 节流
- **T 日志规范**：五类 scope 在两端日志模块统一映射、生产源码零 console 输出、启动过程与信令/编码等内部细节零残留、失败文案为面向使用者的中文口语
- **U 界面呈现**：低饱和统一色板与柔深全屏遮罩、观看端控制条默认透明不遮挡且静止自动收起、被控端玻璃提示卡片、日志级别圆点标识、图标全部内联 SVG、拖拽高亮跟随主题变量
- **V 被控端点击持续可用**：按键看门狗 8 秒超时自动释放残留按下态（含真实定时器行为验证）、抬起事件无门控兜住失焦复位、注入事件直接播放无光标判定
- **W 任务栏/桌面点击**：Windows 回归 nut.js 纯事件模型（真实 mock 验证每条 SendInput 只注入一个 INPUT、按键无 MOVE/ABSOLUTE 标志、按键前补位保证 hit-test 精确、坐标用 nut.js ceil(px*65536/w)、SendInput 失败保留按下态且看门狗重试成功后清空、抖动/窗口激活/锚点/启动清键态全部移除）、up 携带最后有效画面坐标、无 Sleep、INPUT 缓冲与屏幕尺寸缓存复用；macOS 光标直接 warp 到真实目标（含 Dock）不做钳制、点击事件坐标取 lastPos（含真实 warp 断言）
- **Y 原生无光标采集**：macOS `showsCursor=false` 从源头关光标、helper 编译为可执行文件、stdout 跨 chunk 帧拼接、IPC Buffer 零拷贝、canvas captureStream 生成视频轨、失败回退 getDisplayMedia、断开时释放 blob URL 并回收 helper
- **Z 本地抓屏后端**：三端按平台分派；Windows `BITMAPINFO` 32bpp + 负高度、`GetDIBits` 输出 BGRA；Linux 用真实 koffi 从 XImage 偏移读 depth/bytesPerLine、BGR→BGRA 转换含 alpha=255、多像素按行步进无越界；`available` 三端判定；`stop` 回收 helper、定时器与抓屏器
- **X 断开即时感知与点击兜底**：禁用隐藏窗口的定时器节流、控制通道 onclose 立即触发统一断连、被控断开幂等只清理一次；Windows 按键是单条 SendInput 的纯按键（无同步 Sleep）、看门狗释放残留按键、复用 INPUT 缓冲与屏幕尺寸缓存
- **AA 点击全链路端到端回放**：真实 `monitor.js` 采集一次单击带微动，全部事件送入可靠通道，再喂给真实 `input.js` 注入并解析 SendInput 的每条 INPUT；断言序列为 MOVE → 补位MOVE → DOWN → MOVE → UP、按下前补位精确、抬起是纯事件不插 MOVE，并覆盖控制事件先到的乱序场景
- **AB 提权下原生拖放接收窗口**：mock koffi / Win32 消息真实加载 `win-drop-target.js`，验证颜色键透明窗口样式与 `DragAcceptFiles` 注册时序、`WM_DROPFILES`/`WM_COPYGLOBALDATA` 放行、窗口过程按 `DragQueryFileW` 取回全部 Unicode 路径（含中文路径与字符数/字节数换算）、点击复用文件选择、上传区坐标按 DIP 与缩放换算并对齐、前台或鼠标进入上传区时置顶、弹窗关闭归零收起、重复窗口类容错、停止时释放回调与原生资源

测试通过 mock 加载项目真实模块，不修改产品代码、不产生持久化副作用，可放心在每次改动后重复运行。

> 自动化断言验证的是 API 调用与坐标数学闭环。被控端光标是否随主控端同步、画面里是否无第二个指针，需在真机观察；`node tools/verify-native-capture.js` 验证原生无光标采集帧链路。两端实际 WebRTC 传输延迟需双机联调确认。

## 日志

日志统一走 `src/core/logger.js`（主进程）与 `src/renderer/renderer-logger.js`（渲染层）。主进程与渲染层共用五类来源名，面板与数据库里看到的是同一套分类：

| 分类 | 涵盖内容 |
| --- | --- |
| 远程连接 | 建连、信令、屏幕采集、网络地址 |
| 键鼠控制 | 注入器状态、输入监听、无光标采集 |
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

源码按职责分层到 `src/` 六个目录，根目录只保留入口页面、配置、文档与测试：

```text
src/core/                    通用基础设施（不依赖业务层，单向被上层引用）
  context.js                 共享上下文（app/win/db/args/ipv6/quitting）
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
src/control/                 被控端键鼠与采集（koffi FFI）
  input.js                   键鼠注入（Windows/macOS/Linux）
  native-capture.js          三端无光标屏幕采集（GDI / X11 / ScreenCaptureKit）
src/win/                     Windows 安全桌面输入（仅 win32，失败静默降级）
  secure-input-bridge.js     主进程侧：SYSTEM helper 拉起 + 命名管道转发
  secure-input-helper.js     SYSTEM 侧：切 Winlogon 输入桌面后注入键鼠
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
