# 联机小方块 · 线路层交接（给 Codex）

分工：Muse 负责线上线路（已跑通），Codex 负责游戏内容开发。本文是线路层现状，游戏逻辑在此之上改。

## 现状（一句话）

深圳（Rey）与武汉朋友已实测互通：游戏页面与联机中转同源跑在 Rey 电脑上，经 SakuraFrp 台湾节点穿透出公网，朋友微信里打开链接输房间密码即可进。

## 入口与部署

- 公网入口：https://www.h067a9a7e.nyat.app:24713/ （SakuraFrp 隧道 game_test，中国台湾 CHT1 节点，TCP 24713 → Rey 电脑 127.0.0.1:8792，自动 HTTPS + 免费子域正规证书）
- 中转服务：Rey 电脑 `D:\program\Muse工作区\mp-relay\`（server.js + index.html），计划任务 `MuseMpRelay` 开机自启，Node 零依赖，监听 8792
- 源码仓库：GitHub `SORR1-CN/multiplayer-demo`（公开），GitHub Pages 同步一份页面作备用入口
- 本地源码：Muse VM `~/workspace/multiplayer-demo/emqx/`（index.html 页面、relay/server.js 中转）
- 改页面后部署：覆盖 Rey 电脑 mp-relay\index.html 并重启计划任务 MuseMpRelay；同时推 GitHub 保持一致
- 前提：Rey 电脑开机 + SakuraFrp 隧道 game_test 开启，宿舍断电则不可用

## 架构与协议（改游戏时不要破坏）

- 单文件页面，无 CDN 依赖（国内 CDN 不可靠），内嵌最小 MQTT 客户端
- 房间密码不进页面源码、不发服务器：PBKDF2（15 万轮，盐含房间号）派生 topicId + AES-GCM-256 密钥，所有游戏消息加密后传输；错密码进不了房、读不出内容
- 四条线路自动测速选最快，连不上自动切线，邀请链接带线路参数，两人必须同线路：
  1. 本机穿透（frp 同源 WebSocket，主力）
  2. 新加坡中转（Render 免费 mp-relay-oedf.onrender.com，闲置休眠）
  3. 新加坡 MQTT（EMQX Cloud 免费版，客户端认证在页面配置里，消费上限 $0）
  4. 全球线路（EMQX 公共 broker 兜底）
- 中转协议（relay 线路）：`wss://host/ws?room=<topicId>&id=<playerId>`，帧为 JSON `{t, d}`，d 是 AES-GCM 密文 base64；t ∈ state/pos/star/ping/pong/leave/welcome；服务端只转发密文、保留每人最新 state 与 star 供后进者同步，不读内容
- MQTT 线路：主题 `mp1/<topicId>/state|pos|ping/<playerId>` 与 `mp1/<topicId>/star`，state/star retained，Will 清理离线状态
- 同步节奏：位置 15Hz（仅移动时）、状态 1Hz 心跳、ping 1Hz 显示中位延迟；客户端做坐标钳制、人数上限、解不开的包直接丢弃
- 页面自带测速与「复制延迟报告」按钮，联机问题先让对方发报告

## 实测延迟（2026-12-15 晚高峰）

- Rey 深圳 Edge：本机穿透游戏内 156ms（系统代理未绕开所致；直连实测约 95ms，SakuraCat 规则改 www.h067a9a7e.nyat.app 直连可达）
- 武汉朋友 iPhone 微信 4G：本机穿透中位 161ms，新加坡 MQTT 141ms（到服务器回声，位置同步单程仍是穿透更优，约 130ms vs 约 150ms），全球线 235ms，Render 489ms
- 深圳→台湾节点 TCP RTT 约 46–58ms；深圳→新加坡运营商下限约 140ms RTT，换服务商压不下去
- 已排除：EMQX 国内公共节点（上海节点已不存在，域名指向海外）、WebRTC 直连（宿舍对称 NAT）、声网/巴法云（未测，frp 已够用）、腾讯云轻量广州 ¥68/年（长期方案，未购买）

## 约束（Rey 定）

- 免费优先、轻量化、私有化/密码进房，防公网攻击与蹭房
- 付费路线先报成本经 Rey 点头；免费额度撞限先停下问，不静默换付费
- 网络类改动自带数据抓取测试，延迟自己测，不等 Rey 实测才知道
