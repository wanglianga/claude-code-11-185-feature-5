# 听证主持端 · 双入口发布与 Source Map 离线定位

听证主持端把同一个议项组件发布到 **官方站** 与 **合作社区自托管页**：两边发行号相同、
脚本文件名相同，但同一公开异常落在不同生成位置。社区维护员拿到公开交付后，可以
**离线** 把公开异常定位回公开组件原来的语句；内部审核逻辑、专用路径和行信息仍属私有。

技术栈：React + TypeScript + Vite + Node.js（Express），Chromium（Playwright）用于实际触发异常。

## 快速开始

### 本地启动（开发/体验）

```bash
npm install                 # 安装依赖（已配置 npmmirror 源）
npm run build:entries       # 构建首次发行 R1（1.0.0），产出公开交付与私有 map
npm run server              # 启动三个入口
```

启动后访问：

| 入口 | 地址 | 说明 |
| --- | --- | --- |
| 官方站（公开） | http://127.0.0.1:8080 | 居民看议项、提意见、读获准答复 |
| 社区自托管页（公开） | http://127.0.0.1:8081 | 同上，与官方站同一次发布 |
| 主持端（内部站） | http://127.0.0.1:8082 | 主持人受理、答复、改发 |

**测试账号**：主持人 `host` / `Hearing-2026!`（居民侧无需账号）。

本地开发前端：`npm run dev`（Vite 开发服务器，默认官方站入口；
`ENTRY=community npm run dev` 为社区入口）。

### Docker 一键启动

```bash
docker compose up --build
```

镜像构建时会自动完成 `npm ci` 与首次发行构建，启动后三个端口同上。

## 专题：听证答复关闭时间更正（20:00 → 19:00）· 当前入口与历史证据入口

本专题在同一服务内新增一条**更正双入口**链路，对应验收场景：听证答复把“报名暨书面意见提交”的
关闭时间从 **20:00 更正为 19:00**；居民从旧书签查当前能否办理，查证人员凭证据链接复原当时公布的
旧全文。核心约束：

- **当前入口轻量、只给已确认结论**：更正未确认时明确提示“暂不能确认，请等待”，不把拟改时刻当结论；
- **历史证据入口独立、凭链接键复原不可变旧稿**：旧全文约 170 KB（含 8 份资料正文），当前查询
  接口与当前页面**拿不到历史全文**；证据接口无键/错键一律 403；
- **旧标签与浏览器后退不被旧时间误导**：旧公告页正文永远保留发布时的 20:00（证据事实），
  顶部状态条/更正横幅在加载、`pageshow`（含 bfcache 恢复）、标签重新可见与 2 s 轮询时重新核对
  当前结论，更正后自动显示 19:00 与更正编号，并链接到当前入口；
- **性能预算（Chromium，4 Mbps / 120 ms 往返节流）**：当前已确认结论页面内渲染 ≤ 1.2 s；
  首次调旧稿/证据复原 ≤ 1.8 s。

### 四个可独立打开的入口（`npm run server` 后即可用，无需先 `build:entries`）

| 入口 | 地址（默认 8080 官方站；主持控制台在 8082） | 面向角色 / 读取范围 |
| --- | --- | --- |
| **当前办理入口** | http://127.0.0.1:8080/current?agendaId=agenda-xfl-update-2026 | 居民（旧书签/直达，免登录）；仅读轻量当前结论（约 3.3–3.5 KB，8 条资料索引，无旧全文） |
| **旧书签公告页** | http://127.0.0.1:8080/notice/agenda-xfl-update-2026 | 从旧书签进入的居民；正文为第一版旧全文（20:00），顶部实时状态条随更正更新为 19:00 |
| **历史证据入口** | http://127.0.0.1:8080/evidence/snap-xfl-20261208-r1?k=evk_xfl20261208_r1_9f3a7c2e8b1d4a6f0c5e2b8a7d3f1c90 | 查证人员；证据链接含能力键，返回不可变快照（约 170 KB：28,698 字旧全文 + 8 份资料完整正文） |
| **更正接收控制台** | http://127.0.0.1:8082/host/corrections | 主持人，账号 `host` / `Hearing-2026!`；登录后可“接收为待核实更正”或“接收并直接发布”，待核实记录可“确认发布” |

上述页面均为零依赖单文件 HTML（内联 CSS/JS，位于 `entries/current.html`、
`entries/evidence.html`、`entries/old-notice.html`、`entries/host-correction.html`），
由 `server/correction-routes.mjs` 直接发送；同一组路由在 8080/8081/8082 三个端口都挂载。
若直接用 `file://` 打开 HTML，页面会回退访问 `http://127.0.0.1:8080` 的 API（已开 CORS）。

### 接口与状态机（`/api/correction`）

- `GET /current?agendaId=...`：当前视图。`state=confirmed` 时返回 `conclusion`
  （时刻 `closingClock`、中文标签、办理窗口状态、更正号、证据链接、轻量材料索引）；
  `state=pending` 时 `conclusion=null` 并附待核实更正摘要——前端据此显示等待。响应 `no-store`。
- `GET /version?agendaId=...`：极轻量版本信号（`rev/state/closingClock`），供页面轮询。
- `GET /notice/:agendaId/meta`：旧公告引导（快照号、证据键、链接）；服务端渲染
  `/notice/:id` 时已把该引导注入 HTML，旧稿首屏少一次串行请求。
- `GET /evidence/:snapshotId?k=...`：证据完整快照；键不匹配返回 403，快照不可变、可缓存。
- `POST /intake`（主持令牌）：接收更正 → 记录 `status=received`、当前状态转 `pending`。
- `POST /corrections/:id/confirm`（主持令牌）：确认发布 → 当前结论切换为新时刻
  （本专题 20:00→19:00，更正号 `CORR-YYYYMMDD-NN`），旧快照原样保留。
- `POST /publish`（主持令牌）：接收并发布一步完成；`GET /corrections`（主持令牌）列记录。
- 主持令牌复用既有 `/api/host/login` 与 `server/store.mjs` 的令牌体系；更正数据独立存于
  `data/correction.json`（可用环境变量 `CORRECTION_DB` 改路径）。

### 手动演练（约 2 分钟）

```bash
npm install
npm run server            # 另开终端；Docker 方式：docker compose up --build
# 1) 浏览器打开旧书签公告页 → 看到旧全文与 20:00，页脚有证据链接
# 2) 打开 http://127.0.0.1:8082/host/corrections ，用 host / Hearing-2026! 登录
# 3) 点“① 接收为待核实更正”（新时刻已预填 19:00）
# 4) 打开 http://127.0.0.1:8080/current?agendaId=agenda-xfl-update-2026
#    → 显示“更正正在核实，暂不能确认当前办理时间，请稍候”
# 5) 回控制台对 CORR 记录点“确认发布该更正”
# 6) 刷新/等待当前入口 → 300ms 级显示已确认 19:00 与更正号；
#    旧公告标签自动出现 19:00 横幅，后退恢复后状态条重新校验为 19:00；
#    证据链接打开仍是 20:00 的完整旧公告。
```

### 本题的 Chromium 验收（实际执行结论）

```bash
npm run verify:correction
```

> 首次在新环境运行前需具备 Playwright 的 Chromium（本隔离容器已预装并实测可用）；
> 若提示缺少浏览器，执行：
> `PLAYWRIGHT_DOWNLOAD_HOST=https://registry.npmmirror.com/-/binary/playwright npx playwright install chromium`。

该脚本（`tools/verify-correction.mjs`）自行启动隔离服务（端口 8090/8091/8092、
独立 `diagnostics/correction-verify.db.json`，**不需要** `build:entries`），用 Playwright
启动本机 Chromium 并通过 CDP 施加 **4 Mbps（下行 500,000 B/s）+ 120 ms 延迟**节流，
严格按“先打开旧公告 → 接收更正（pending 等待分支）→ 确认发布 → 旧标签/后退/冷会话
三通道分别访问当前与历史”的顺序执行，共 **54 项断言全部通过、0 个页面脚本错误**
（最近一次执行：Node v22.14.0 / Playwright 1.65.2 / Chromium 159.0.8154.6，
报告 `diagnostics/correction-verify-report.md`、JSON 同名 `.json`、截图
`diagnostics/correction-shots/`）。实测等待（页面内 `performance.now()` 计时）：

| 场景 | 页面内耗时 | 墙钟 | 预算 |
| --- | ---: | ---: | ---: |
| 旧标签首次打开旧公告（首次调旧稿，含 170 KB 快照） | 720 ms | 1069 ms | ≤1800 ms ✅ |
| 更正待核实时当前入口提示等待 | 321 ms | 487 ms | ≤1200 ms ✅ |
| 旧标签 / 后退 / 冷会话 → 当前已确认 19:00 | 325 / 321 / 333 ms | 423 / 434 / 467 ms | ≤1200 ms ✅ |
| 旧标签 / 后退 / 冷会话 → 历史证据复原 20:00 | 684 / 660 / 764 ms | 1043 / 1071 / 1101 ms | ≤1800 ms ✅ |
| 后退回到旧公告后的状态重验 | 549 ms | 244 ms | ≤1200 ms ✅ |

三通道矩阵核对结果：当前入口均为 **19:00**、历史证据均为 **20:00**、议项均为
`agenda-xfl-update-2026`（幸福里片区城市更新方案听证会）；冷会话当前页网络请求只含
`/api/correction/current`（实测 3,829 B），证据页才请求 `/api/correction/evidence`
（实测传输 169,987 B / 465 ms）；证据资料 8 份均可展开读取正文。访问控制另断言：
证据接口无键/错键 403、更正写接口无令牌 401、发布后旧快照仍为 20:00 且 `immutable=true`。

> 同一套服务也保留基线任务的“双入口发布 + Source Map 离线定位”能力（`npm run verify`，
> 最近一次在本隔离环境复跑为 **18/18 通过**）；更正专题与基线流程共用 `server/index.mjs`
> 与主持端令牌体系，路由为纯增量挂载，不影响原有三入口与构建管线。

## 本题的验证方式（基线：双入口发布与 Source Map 离线定位）

```bash
# 首次验证前需安装 Chromium（用于实际触发异常）：
PLAYWRIGHT_DOWNLOAD_HOST=https://registry.npmmirror.com/-/binary/playwright npx playwright install chromium

npm run verify
```

`npm run verify` 端到端执行并逐项断言（共 18 项）：

1. **可重建**：同一发行构建两次，`assets/app.js` 字节级一致（两个入口分别校验）。
2. **两个本地 Chromium 入口实际触发同一异常**：官方站与社区站各用一个 Chromium
   实例打开同一议项（`agenda-parking-oldtown`，其听证日期 `2026-02-30` 不存在），
   异常栈均经过多个可公开的共用组件
   （`AgendaItemCard → DeadlineBadge → formatDeadlineBadge → describeHearingSchedule → parseHearingDate`）。
3. **同一异常落在不同生成位置**：如 R2 中官方站 `56:4418`、社区站 `66:4418`。
4. **实际办理申请和答复**：居民在两个入口提交意见；主持人在内部站登录、受理、
   答复并获准公示；居民在社区入口读到获准答复；主持人尝试违规答复被内部审核
   引擎拒绝并记录内部栈。
5. **改发**：主持人在内部站点击“改发”，服务端把新获准补开听证日写入共用开放
   数据源并重建两个入口，发行 R2（1.0.1）。
6. **离线定位到同一获准语句**：把两边可取得的诊断资料组装到独立目录
   `offline-env/`（不访问内部站），两条当前信号（不同生成位置）都定位到
   `approved-sources/date/hearingDate.ts:94` 的同一条获准语句。
7. **历史栈归属**：交错加入两条仅有原入口标识和生成位置的历史栈（R1 时期采集），
   诊断工具在各次发行中按“栈列与映射段首对齐距离”试配，历史栈唯一完整命中 R1，
   对到 R1 获准出处；对照实验显示同一位置错配到 R2 时无法解析。
8. **内部完整栈**：内部维护员用私有完整 map 解析同一异常，公开 map 缺失的 6 帧
   （react-dom 等）全部可解；私有资料含 `src/entries/*`、`src/private/review/*`
   等专用路径与行信息；公开交付与离线环境经全文扫描不含任何内部痕迹。
9. **指标记录**：两边资料量、共用内容量、公开调试材料累计、离线定位等待，
   汇总于 `diagnostics/metrics-report.md`。

验证结论（实际执行）：2026-12-10 在本隔离工作区复跑 `npm run verify`，**18/18 项通过**；
公开调试材料累计 53,721 B（52.5 KiB）≤ 120 KiB；共用开放源文件 20 个共 74,446 B（72.7 KiB）≈ 72 KiB；
4 条栈离线定位合计等待 344.3 ms（逐条约 76.8–99.2 ms）。
更正专题另跑 `npm run verify:correction`，**54/54 项通过**（数据见上文专题章节）。
（Docker 构建未在本隔离环境执行——该环境无 Docker 守护进程，请以 `docker compose up --build` 实际运行为准。）

### 手动离线核对（社区维护员视角）

```bash
npm run verify                                   # 生成 offline-env/ 后
node tools/diagnose.mjs --pkg offline-env        # 离线定位全部公开栈
node tools/diagnose.mjs --pkg offline-env \
  --stacks offline-env/stacks/historical-official.json   # 单条历史栈
```

诊断工具只读取 `offline-env/` 内的公开交付（公开 map + 一套获准出处 + 公开栈），
纯本地文件解析，不访问内部站。

### 内部维护员查完整内部栈

```bash
node tools/diagnose.mjs \
  --private-map private-maps/R2/official.app.js.map \
  --stack diagnostics/stacks/R2-official.json
```

私有完整 map（`private-maps/`）含全部源码与行信息，绝不进入公开交付。

## 公开交付的隐私边界

- 公开 map 由 `tools/make-public-map.mjs` 从完整 map 裁剪：只保留获准出处
  （`shared/` 共用开放组件）的映射段，丢弃入口引导、内部源码、node_modules
  等全部未获准映射；不含 `sourcesContent`，`names` 清空。
- 获准出处（`approved-sources/`，约 72 KiB 共用开放源文件）每次发行只保留
  **一套**，官方站与社区站共用，不随入口重复。
- 内部审核逻辑在 `src/private/review/`（仅主持端内部站构建包含）；
  内部完整 map 在 `private-maps/`；两者都不进入公开交付。
- 公开调试材料（两次发行 × 两个入口的公开 map + 公开栈）累计 ≤ 120 KiB，
  以解包后的实际交付字节计算，重复文件分别计入。

## 目录结构

```
shared/            共用开放组件源码（获准公开，约 72 KiB）
  date/            听证日期组件（公开异常抛出点）、公开日历、补开日表
  agenda/          议项卡片、列表、截止日徽章、意见表单等共用组件
  content/         参与指南、公开章程、术语表等获准公开文案
src/
  main.official.tsx / main.community.tsx / main.host.tsx   三个入口
  entries/         入口专用引导代码（社区引导更长 → 生成位置不同）
  app/             居民端应用与诊断上报
  host/            主持端应用（内部站）
  private/review/  内部审核逻辑（私有，不随公开交付提供）
server/            Node.js 服务端：三个入口、API、JSON 存储、改发管线
  correction-content.mjs  更正专题：确定性生成旧公告大全文与 8 份资料正文（不可变快照）
  correction-store.mjs    更正状态机（confirmed/pending、接收→确认发布）与双范围视图
  correction-routes.mjs   /api/correction 接口与 /current、/evidence、/notice、/host/corrections 页面路由
entries/           三个 React 发行入口 HTML（official/community/host，Vite 输入）
  current.html / evidence.html / old-notice.html / host-correction.html
                   更正专题的四个零依赖独立入口页（当前 / 历史证据 / 旧书签公告 / 更正控制台）
tools/
  build-release.mjs    发布构建管线（三入口构建 + 公开交付组装 + 隐私自检）
  make-public-map.mjs  公开 map 裁剪（仅获准出处）
  capture.mjs          Chromium 双入口触发异常 + 实际办理流程
  assemble-offline.mjs 组装离线环境
  diagnose.mjs         离线定位（公开模式 / 私有模式）
  metrics.mjs          指标汇总
  run-demo.mjs         npm run verify 端到端编排（基线 18 项）
  verify-correction.mjs npm run verify:correction 更正专题 Chromium 节流验收（54 项）
releases/<R?>/     各次发行的公开交付（generated）
private-maps/      内部完整 map（generated，私有）
offline-env/       离线核对环境（generated）
```

## 说明

- 数据存储为 `data/db.json`（演示用 JSON 文件，首次启动自动播种三个议项，
  其中 `agenda-parking-oldtown` 的听证日期为非法日期，用于触发公开异常）。
- 本演示的账号与数据仅用于隔离开发和测试，不作为生产配置。
