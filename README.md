# 野簿 · 现场记录

现场人员用手机离线记录点位观察和位置，回到网络后仍可核对本机留存的日志。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 观察点位 | `site` | 观察点位 | 点位名称、区域名称、路径编号 |
| 步行路线 | `route` | 步行路线 | 起始点位、终止点位、路段长度 |
| 到访记录 | `visit` | 到访记录 | 到访时刻、观察人员、点位名称 |
| 现场气象 | `weather` | 现场气象 | 云量记录、风力等级、观测时刻 |
| 地表记录 | `surface` | 地表记录 | 地表类型、覆盖程度、观测范围 |
| 采样标记 | `sample` | 采样标记 | 样点编号、采样深度、采样方法 |
| 随手笔记 | `note` | 随手笔记 | 记录地点、观察主题、记录人员 |
| 定位记录 | `location` | 定位记录 | 定位时刻、经纬坐标、定位精度 |
| 照片索引 | `photo` | 照片索引 | 拍摄对象、拍摄时刻、来源设备 |
| 手绘草图 | `sketch` | 手绘草图 | 草图名称、绘制范围、绘制时刻 |
| 物种观察 | `species` | 物种观察 | 物种名称、个体数量、活动迹象 |
| 路况异常 | `hazard` | 路况异常 | 道路名称、通行状况、发现时刻 |
| 随行器材 | `gear` | 随行器材 | 器材编号、校准时刻、电量记录 |
| 草稿整理 | `draft` | 草稿整理 | 草稿标题、修改时刻、对应点位 |
| 日志复核 | `review` | 日志复核 | 记录编号、复核人员、修订说明 |
| 行程汇编 | `bundle` | 行程汇编 | 行程名称、覆盖日期、汇编人员 |
| 交付记录 | `exportlog` | 交付记录 | 导出范围、接收人员、交付时刻 |
| 班次交接 | `shift` | 班次交接 | 出发人员、接替人员、交接地点 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `field-notebook:entries` 这一项，或调用 `resetModule(模块)`。

## 工作台使用

移动入口 /desk/index.html。使用 HTTPS 或 localhost 首次在线打开。草稿存于 localStorage，确认的日志存于 IndexedDB。支持定位、离线重开及 JSON 导出，数据按设备及站点保留。

### 定位失败后的恢复与定位读数生命周期

本次工作的定位精度门槛为 30 米，规则同时落在移动页（`public/desk/location.js` 纯逻辑 +
`storage.js` 存储）和工作台定位记录模块（`src/domain/location.ts`）：

- 每次点「记录当前位置」都先生成一条定位读数再发起定位，失败、超时或回复迟到也有记录；
  读数按发起时的草稿编号与内容快照归属，迟到回复只进定位记录，不会反向改写手工修改后的
  草稿或已保存的观察。
- 草稿允许在没有有效定位时直接保存为手工观察（`point` 为 `null`），保存后坐标即冻结；
  重开页面会恢复未保存草稿并明确显示「定位进行中 / 有可用定位 / 超差不可用 / 尚未定位」。
- 读数状态分待受理、留痕（定位失败或误差超 30 米，如 80 米读数）、已确认、已撤回。
  确认位置只能关联**已保存且带实测坐标**的观察，从同观察编号下未撤回、精度达标的待受理
  读数中选误差最小的一笔采用，回执记录实际采用的坐标、误差与全部候选编号，可逐项核对。
- 撤回实际采用过的读数会解除观察上的确认关系，但观察保存时的坐标原样保留可回查；撤回项
  永久退出候选池，下一次确认可用其余合格候选（如 18 米读数）继续，不会沿用已撤回数据。
- 本机日志导出的观察数组对历史文件兼容：没有 `point` 字段的旧记录按「尚未定位」照常读取；
  定位读数另有单独的导出按钮。IndexedDB 从 v1 升级到 v2 时新增读数仓库并保留历史观察。

## 测试

```bash
cd frontend
npm test
```

测试基于 Node 内置 `node:test`，用 esbuild 即时转译 TypeScript 并解析 `@/` 别名（见
`tests/loader.mjs`），无需额外依赖：`tests/desk-location.test.mjs` 覆盖移动页定位竞态、
门槛、确认与撤回、旧记录兼容；`tests/workbench-location.test.ts` 覆盖工作台定位模块的
领域规则与 `local-service` 动作流转。
