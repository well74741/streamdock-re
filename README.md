# Stream Dock M18 控制台（精简版）

自研 Stream Dock M18 驱动：一个本地图形控制台，**不经过官方 Stream Dock 软件**，自己接管设备的按键、屏幕和 24 颗灯珠。
本分支（`slim`）只保留最常用的部分：普通场景、时钟场景、灯光、待机图片、自动息屏。

## 打开方式

**绿色版**：[下载最新免安装版](https://github.com/well74741/streamdock-re/releases/latest)，把 `M18Console-Portable-<版本>.zip` 解压到任意文件夹，双击 `M18Console.exe`
（不写注册表、不建快捷方式、不用管理员权限，换电脑直接拷整个文件夹）。

**从源码运行**：双击 `启动 M18 控制台.bat`。

会启动本地服务（`127.0.0.1:8642`）和一个 Edge 应用窗口（无地址栏）。重复启动只会复用已有实例，并替换掉旧窗口。

## 打包（只出绿色版）

完整的打包步骤见 [docs/打包与安装指南.md](docs/打包与安装指南.md)。

双击项目根目录的 **`打包.bat`**（缺 Python / 依赖会引导安装），或：

```bash
python packaging/build.py      # 先检查环境，缺 Pillow / PyInstaller 会询问后自动安装；需要 ws-sdk/ 已就位
```

产物只有：`dist/release/M18Console-Portable-<版本>.zip`（约 23 MB，版本号在 `app/version.py`）。

- 自带 Python 运行时和官方 WebSocket SDK，对方电脑**不需要装 Python**
- 解压即用，放到哪个目录都行；不写注册表、不建快捷方式、**不需要管理员权限**
- 用户数据（配置、场景、按键图片）在 `%APPDATA%\M18Console`，换程序版本不丢；
  `%APPDATA%` 写不进去时自动改用程序旁边的 `data\`
- **不带**插件、MCP、图标库、相册、幻灯片、灯效库；首次运行只自带一个「时钟」场景（可在场景列表新建“普通场景”）
- 不含任何用户素材或本机官方驱动内容

程序没有数字签名，首次运行时 Windows 可能提示「已保护你的电脑」，点「更多信息 → 仍要运行」即可。

## 架构（重要）

```
浏览器 UI ──HTTP/SSE── server.py ──WebSocket── StreamDockWebsocketSDK.exe ──HID── M18
```

- 设备 IO **全部走官方 WebSocket SDK**（`ws-sdk\StreamDockWebsocketSDK.exe`，默认端口 9002）。
  早期版本直接用 `transport.dll` 操作 HID，**收不到按键**——原因是设备必须先收到 `read` 命令
  才会开始上报输入，而 transport.dll 没有暴露这条命令。
- 连接成功后发给 SDK 的第一条设备命令必须是：
  ```json
  { "event": "read", "path": "<设备path的base64>", "payload": {} }
  ```
- 设置按键图片的字段是 **`imgData`**，且必须是带前缀的 data URI：
  `data:image/jpeg;base64,...`（写成 `imageData` 会被 SDK 静默忽略，表现为"命令发了但屏幕不亮"）。
- 其余命令：`setBrightness` / `setLEDBrightness` / `setSingleLedColor` / `refresh` / `clearAllIcon`。

## 当前功能

- **普通场景**：15 个键 + 3 个导航键（默认 ◀ ⌂ ▶ = 上一页 / 第一页 / 下一页），多页面、文件夹、新建/改名/删除/排序/停用；
  按键画面（图片、动图）、动作（打开程序 / 文件夹 / 网页、热键、媒体控制、控制台动作等）；
  媒体键除了播放 / 暂停、上一首 / 下一首、停止、静音、音量、屏幕亮度外，还有「快进 15 秒 / 快退 15 秒」：
  通过 Windows 媒体会话（SMTC）把当前播放器的进度前移 / 后移 15 秒，Chrome / Edge 等浏览器和支持系统媒体控制的播放器都适用；
  拖入程序 / 快捷方式 / 脚本 / 文件夹即绑定为「打开」，拖入图片即换该键画面（点「保存」才写入）；
  右键按键可复制 / 粘贴 / 删除；场景可导出/导入 `.m18scene`。
- **时钟场景**：整板 15 个键拼成一个数字时钟（默认同时显示日期、星期、秒数，点按按键不再切换），
  外圈灯带沿用右侧灯光设置；在场景列表里新建「时钟场景」即可。
- **灯光**：常亮 / 彩虹 / 呼吸 / 流光 / 渐变 / 涟漪 / 自定义、颜色、亮度、速度、反向流动；按键涟漪在屏蔽按键时也照常亮。
- **待机画面**：只保留待机图片（选图 / 默认壁纸）、铺放（填充 / 完整 / 拉伸）、缩放、间隙、待机亮度、闲置秒数。
- **自动息屏**：待机卡片第一行的开关 + 15 秒–30 分钟时长滑条；和待机画面二选一（开一个另一个自动关）；
  息屏后按任意键或做任何控制台操作都会唤醒并回到原来的场景；唤醒后顶部「屏幕」开关状态同步。
- **设备救援**：设备设置里「重新连接并接管 / 恢复画面 / 拔插设备（软件）/ 重播动图（对齐）/ 退出控制台」。
- **屏幕物理间隙**：固定 `KEY_GAP = 27`（全板统一，不可改）。
- **屏幕方向**：0° / 90° / 180° / 270°；开机自启、关窗口收进托盘、配置导出 / 导入 / 恢复备份。

## 关键参数

| 名称 | 值 | 说明 |
|---|---|---|
| `PORT` | 8642（被占用会往后找） | 控制台界面端口（`--port` 可覆盖） |
| 设备 SDK 端口 | 9002 | `StreamDockWebsocketSDK.exe` |
| `KEY_GAP` | 27 | 屏幕物理间隙（固定） |
| 自动息屏范围 | 15–1800 秒 | 0 = 关闭 |
| 待机时长范围 | 3–300 秒 | 壁纸闲置后出现的时间 |
| 默认灯光 | 流光 2.0× / `#00aaff` / 亮度 100 | 新配置默认 |

## 目录

```
app/
  server.py             HTTP 服务、设备连接、主循环、脚本入口
  app_scenes.py         场景、按键输入与动作、导入导出
  app_scene_keys.py     时钟场景自己的按键层（默认动作、输入分发）
  app_effect_scenes.py  时钟场景（内置 effect-clock.js）的启停
  app_effects.py        时钟宿主运行时（后台 Edge / Worker 产帧）
  app_lighting.py       灯光引擎与状态快照
  app_media.py          按键图片 / 素材、旋转、壁纸
  app_pages.py          多页面、文件夹、配置读写
  app_render.py         按键渲染、待机画面、Dock 同步预览、原生动图
  core.py               常量、数据目录、输入模拟、动作标签
  wssdk.py              WebSocket 客户端 + SDK 设备封装
  tray.py               系统托盘
  ui/                   界面（原生 HTML / CSS / JS，无构建步骤；改完把 index.html 里的 ?v= 版本戳加一）
packaging/build.py      打绿色版 zip（PyInstaller）
tools/verify_portable.py 校验免安装包（前端资产、冻结后端、真实 exe 时钟宿主）
docs/                   打包与安装指南、抓包指引
```

- 运行：`python app/server.py`（`--no-browser` 只起服务）；改了 Python 要重启：
  `POST /api/quit`（带 `Origin: http://127.0.0.1:8642`、`Content-Type: application/json`）后再启动
- HTTP 写接口要求同源 `Origin` + JSON，自己写脚本时带上这两个头
- 代码注释、界面文字用中文

## 每轮修改后的测试交付

用户要求：**每次修改完成后，都更新本地免安装版，方便立即测试。**

- 每轮递增 `app/version.py` 的版本号，构建最新代码；不要只改源码后留旧 exe。
- 通常运行 `python packaging/build.py --yes`（只出绿色版 zip，不收集本机数据）。
- 构建前检查正在运行的控制台归属；不要删除或覆盖仍在运行的程序目录。
- 保留上一个免安装包作为回退，验证 ZIP 完整性、必需资产、时钟宿主是否随包带齐。
- 完成后给出最新 ZIP 与 `dist/M18Console/M18Console.exe` 的本地路径；默认不替用户启动并接管设备。
- **更新本地免安装版不等于提交/推送/公开发布**；提交仍须明确在分支上操作。

## 安全

- 只监听 `127.0.0.1`，不对外网开放；写接口要求同源 `Origin` + JSON。
- 控制台只读写自己的数据目录和用户在按键上指定的路径；没有遥测、没有联网同步。

## 从源码运行

```powershell
python app\server.py --no-browser --port 8642
```

需要 Python 3.12+ 和 Pillow；`ws-sdk\StreamDockWebsocketSDK.exe` 与 `app\` 同级。

## 提交到 Git

```powershell
git add -A
git commit -m "精简版：…"
git push origin slim
```

主分支 `main` 保留完整版，本分支只维护精简版。
