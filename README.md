# 过境雷达 · OrbitPass

> 业余 FM 卫星过境预测 Windows 桌面小组件 —— 免安装、可贴边收起成迷你标签、支持 AMSAT 实时状态与手机扫码 GPS 定位。

![Electron](https://img.shields.io/badge/Electron-33.4.11-47848F?logo=electron&logoColor=white)
![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20x64-0078D6?logo=windows&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-5eead4)

![主界面](assets/preview.png)

## 预览

| 迷你模式（300×232） | 贴边自动隐藏 |
| --- | --- |
| <img src="assets/preview-compact.png" width="360" alt="迷你模式"> | <img src="assets/preview-dock.png" width="420" alt="贴边标签"> |

| 手机扫码定位（电脑端） | 手机端定位页 |
| --- | --- |
| <img src="assets/preview-gps.png" width="360" alt="扫码定位二维码"> | <img src="assets/preview-gps-phone.png" width="220" alt="手机定位页"> |

## 功能

- **过境预报**：预测 ISS、SO-50、SO-131（UNNE-1B）、AO-123 等业余 FM 卫星未来 24 / 48 / 72 小时的过境，显示 AOS / TCA / LOS 时刻、最大仰角、升落方位与持续时间。
- **可调仰角门槛 X**：只显示最大仰角 ≥ X° 的过境；滑杆、`−` / `+` 逐度微调或直接输入，列表、卡片和雷达图即时刷新。
- **21 颗卫星**：默认关注 ISS、SO-50、SO-131、AO-123，另有 AO-91、PO-101、AO-27、CAS-3H、SO-132、Taurus-1、QMR-KWT 2、JAMX01、TEVEL2-1 ～ 9 可在设置中勾选。
- **AMSAT 实时状态**：接入 [status.amsat.org](https://status.amsat.org/) 的全球守听报告，为每颗已收录卫星显示最新状态（活跃 / 仅信标 / 未听到 / 报告冲突 / 近期无报告）与距今时间。
- **下一次过境卡片**：大字倒计时或进行中剩余时间、实时仰角、起止时刻、升落方向、标称上下行频率与亚音。
- **天空极坐标轨迹图**：画出选中过境的完整天空轨迹、AOS / LOS / 最高点，过境进行中显示实时位置及同时在上空的其他卫星。
- **迷你模式**：一键缩成 300×232 紧凑卡片，只保留下一次过境（含仰角表盘）、门槛微调和最近两条预报。
- **贴边自动隐藏**：把迷你卡片拖到屏幕任意边缘松手，自动吸附并缩成常驻小标签（标准 / 更小两种尺寸，名称 / 倒计时 / 最大仰角可开关）；鼠标移入立即展开，移开自动缩回，拖离边缘解除贴边。
- **手机扫码 GPS 定位**：设置页点「手机扫码定位（GPS）」，手机扫码打开 HTTPS 定位页并授权，真实 GPS 坐标经一次性随机令牌回传，电脑自动填入（米级精度）。另有 IP 自动定位（城市级）作粗略兜底。
- **自动更新数据**：TLE 超过 6 小时自动拉取；无网络或接口异常时自动回退到本地缓存 / 内置备用轨道，离线也能预测。
- **桌面友好**：始终置顶（可取消）、记住位置、系统托盘图标（显示 / 隐藏 / 置顶 / 迷你模式 / 退出）。

完整功能、设置项与常见问题见 **[使用说明.md](使用说明.md)**。

## 快速开始

### 方式一：直接运行（免安装绿色版）

到 **[Releases](https://github.com/SpencerGu/OrbitPass/releases/latest)** 下载 `OrbitPass-v1.0.0-win-x64-portable.zip`，整个解压到任意文件夹后双击 **`OrbitPass/启动过境雷达.vbs`** 即可，无需安装 Node.js 或 `npm install`，也能整体复制到任意目录。

> 从网上下载的压缩包：**解压前先右键 zip → 属性 → 勾选「解除锁定」→ 确定**。若首次运行出现「Windows 已保护你的电脑」，点「更多信息」→「仍要运行」（程序未购买代码签名证书，这是系统对下载程序的常规提示）。压缩包内的 `先读我.txt` 有同样的三步说明。

### 方式二：从源码运行

需要 Windows 10 / 11 x64 与 Node.js 18+：

```bash
cd OrbitPass
npm install
npm start
```

> `npm install` 会下载 Electron 33 运行时（约 100 MB，首次较慢）；国内网络可先设置镜像：
> `set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`

首次启动默认位置为北京，可在设置中确认 / 修改位置。

## 手机扫码定位（GPS）

手机浏览器只允许 **HTTPS** 页面调用 GPS，因此仓库附带了一个零依赖的单文件 Node 中转服务 [`gps-relay/`](gps-relay/)：

- `GET /`：手机端定位页面（获取浏览器高精度定位并回传）
- `POST /api/pos`：手机上报 `{ t, lat, lon, acc }`
- `GET /api/pos?t=…`：电脑轮询定位结果
- `DELETE /api/pos?t=…`：电脑取走后立即删除

坐标只按一次性随机令牌暂存在进程内存（最多 10 分钟），电脑取走或取消时立即删除；不设账号、不落盘、不记日志。

默认连接项目作者部署的示例实例（`https://orbitpass-gps.app.workbuddy.host`）。如果自行搭建：

```bash
cd gps-relay
PORT=3000 node server.js   # 由你的 HTTPS 反向代理 / 隧道对外暴露
```

然后通过环境变量让桌面端指向你的实例：

```bat
set ORBITPASS_RELAY_BASE=https://gps.example.com
set ORBITPASS_RELAY_SHARE_CODE=
npm start
```

若你的网关（如某些托管平台）要求分享码参数，把 `ORBITPASS_RELAY_SHARE_CODE` 设为对应值即可；普通自建 `server.js` 不需要分享码，置空即可。

## 项目结构

```
OrbitPass/
├─ main.js                 Electron 主进程：窗口、托盘、贴边、IPC、调度
├─ preload.js              contextBridge 安全桥接
├─ core/
│  ├─ catalog.js           21 颗卫星的频率 / 颜色 / 说明、AMSAT 映射、城市列表
│  ├─ tle.js               TLE 获取（CelesTrak + SatNOGS）、缓存与备用数据
│  ├─ predict.js           SGP4 过境预测（15 秒扫描 + 二分 / 三分精化）
│  ├─ amsat.js             status.amsat.org 抓取、解析、缓存与状态映射
│  ├─ geo.js               IP 自动定位（多接口回退）
│  ├─ phone-gps.js         手机扫码定位：令牌、二维码、轮询中转
│  └─ store.js             设置校验与持久化
├─ src/                    界面（原生 HTML / CSS / JS，无前端框架）
├─ assets/                 图标与预览图
├─ data/fallback_tle.json  内置备用 TLE（其余 data 文件为本地运行时数据，不入库）
├─ gps-relay/              手机扫码定位配套中转服务（Node，零依赖）
├─ 启动过境雷达.vbs         绿色版静默启动（Windows）
├─ Start-OrbitPass.bat     备选启动脚本
├─ 使用说明.md             完整使用手册
├─ 先读我.txt              首次使用三步说明（随免安装包一起分发）
└─ package.json
```

Release 下载的 `OrbitPass-v1.0.0-win-x64-portable.zip` 额外包含 `node_modules/`（Electron 运行时等，约 300 MB 解压后），开箱即用；GitHub 源码仓库不包含它。

## 数据来源与说明

- **轨道**：SGP4（[satellite.js](https://github.com/shashwatak/satellite-js) 6.0.2）；TLE 来自 CelesTrak `GROUP=amateur` 与 SatNOGS，分别缓存、并行获取。
- **AMSAT 状态**：来自 [status.amsat.org](https://status.amsat.org/) 的志愿者守听上报，仅供开机概率参考，不代表卫星此刻一定在发射或一定没开机。
- **频率**：均为标称值，不含多普勒补偿，实际通联请以设备和实时信号为准。
- **时刻**：全部按电脑本地时区显示；过境预测精度依赖 TLE 龄期，界面底部会显示 TLE 龄期，超过 5 天会提醒更新。

## 共同创作者

- **模型共同创作者：[DeepSeek-V4.1-Flash](https://www.deepseek.com/)** —— 参与本项目的需求分析、功能设计、源码实现、界面排版与测试验证全过程；仓库提交带有 `Co-authored-by: DeepSeek-V4.1-Flash` 署名。
- 需求、验收与发布：[@SpencerGu](https://github.com/SpencerGu)
- 感谢以下开源项目与公共服务：[Electron](https://www.electronjs.org/)、[satellite.js](https://github.com/shashwatak/satellite-js)、[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)、[CelesTrak](https://celestrak.org/)、[SatNOGS](https://db.satnogs.org/)、[AMSAT](https://www.amsat.org/)。

## 许可证

[MIT](LICENSE) © 2026 OrbitPass contributors
