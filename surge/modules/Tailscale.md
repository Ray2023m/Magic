# Tailscale 状态监控（Surge 模块）

在 Surge 面板里看 tailnet 状态：设备在线/离线、最后在线时间、DERP 延迟、子网路由（已批准/待批准）、密钥过期提醒；Surge 内 Tailscale 策略的实时上下行速度、累计流量、峰值与活跃连接（经 Surge 内部接口读取，不需要额外凭证）；可选探活 tailnet 内服务（经指定的 Tailscale 策略访问并计时）。每 10 分钟定时巡查，设备上下线、探活恢复/中断、密钥 7 天内过期时发通知，只在状态变化时通知，不刷屏。

## 安装

Surge → 模块 → 安装新模块，粘贴模块链接，启用后在模块参数里填凭证。

## 凭证（二选一）

推荐 OAuth 只读凭证：

1. 打开 Tailscale 管理后台 → Settings → OAuth clients → 新建
2. 权限只勾两个只读：Devices → Core 的 Read（设备在线状态）和 Devices → Routes 的 Read（子网路由显示），其余全不勾，尤其不要勾任何 Write
3. 把 Client ID / Secret 填进模块参数 `OAUTH_ID` / `OAUTH_SECRET`

或 API 令牌：Settings → Keys 生成 `tskey-api-` 开头的令牌填 `TOKEN`。注意 API 令牌权限与账号相同、最长 90 天过期，不如 OAuth 只读安全。

凭证只保存在手机的模块参数里，脚本只把它发往 `api.tailscale.com`。

## 参数

| 参数 | 说明 |
|---|---|
| `TOKEN` | API 令牌，与 OAuth 二选一 |
| `OAUTH_ID` / `OAUTH_SECRET` | OAuth 只读凭证，推荐 |
| `TAILNET` | 默认 `-`（凭证所属 tailnet），一般不用改 |
| `POLICY` | 配置里 Tailscale 策略的名字；流量统计与探活都认它。填错或不填时脚本会自动找名字里带 tailscale 的策略；当前配置里没有 Tailscale 策略时面板会明确提示流量不可用 |
| `PROBES` | 探活目标，格式 `名称@地址:端口`，多个用英文分号分隔，如 `HA@192.168.1.10:8123;NAS@192.168.1.20:5000`。地址可以是 tailnet IP、MagicDNS 名或子网路由后面的局域网 IP；需要 HTTPS 时写全 `名称@https://地址:端口` |
| `NOTIFY` | `true` 开启状态变化通知，`false` 关闭 |

## 说明

- 面板每 5 分钟自动刷新，也可以点刷新手动更新；巡查每 10 分钟一次。
- DERP 延迟是设备向控制面报告的、它到最近 DERP 中继的延迟，不是手机到该设备的直连延迟；直连还是中继、实际通不通，看探活结果。
- 探活子网路由后面的局域网地址时，`POLICY` 必须填对，且该子网路由已在 Tailscale 后台批准。
- 设备「在线」以控制面连接状态为准，刚断网的设备可能延迟几分钟才显示离线。
