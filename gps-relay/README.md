# gps-relay · OrbitPass 手机扫码定位中转服务

给 [过境雷达 OrbitPass](../README.md) 用的零依赖单文件 Node 服务。手机浏览器只允许 HTTPS 页面调用 GPS，所以由它托管手机端定位页面，并在内存里中转一次性的坐标。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/` | 手机端定位页面 |
| `POST` | `/api/pos` | 手机上报 `{ "t": "<token>", "lat": 39.9, "lon": 116.4, "acc": 12 }` |
| `GET` | `/api/pos?t=<token>` | 电脑轮询；未收到返回 `{ ok: true, ready: false }`，收到后返回坐标 |
| `DELETE` | `/api/pos?t=<token>` | 电脑取走或取消后立即删除 |
| `GET` | `/api/health` | 存活检查 |

## 运行

需要 Node.js 18+：

```bash
PORT=3000 node server.js
```

手机浏览器要求页面是 HTTPS，因此需要用 HTTPS 反向代理或隧道把它暴露成公网 HTTPS 地址。服务本身不校验分享码；如果你的网关要求一个 `sharecode` 查询参数，在桌面端设置 `ORBITPASS_RELAY_SHARE_CODE` 即可（页面会把该参数附到接口请求上，服务端忽略未知参数）。

桌面端通过环境变量连接自建实例：

```bat
set ORBITPASS_RELAY_BASE=https://gps.example.com
set ORBITPASS_RELAY_SHARE_CODE=
npm start
```

## 隐私

- 坐标按一次性随机令牌（12 位 URL-safe 字符）暂存在进程内存，最多 10 分钟；
- 电脑取走或取消时立即 `DELETE`；不设账号、不写磁盘、不记日志。

## 许可

[MIT](../LICENSE)
