# 在公司电脑继续 GSCM 询报价工作

这份交接面向接手代码的同事和 AI。公司电脑用于开发、查看控制台和处理业务。生产采集由原 Mac 的专用 Chrome 和 adapter 持续运行。换开发电脑无需重新扫码、搬迁工作站或重启服务器。

## 第一次接手

新电脑装好 Git 后，在准备存放项目的目录执行：

```sh
git clone --branch codex/gscm-rfq-handoff https://github.com/han361769045/mateclaw.git
cd mateclaw
git status --short --branch
git rev-parse HEAD
```

已有克隆先用 `git status --short` 检查自己的改动，然后获取分支。首次检出使用 `git fetch origin` 和 `git switch --track origin/codex/gscm-rfq-handoff`。已经在该分支时，用 `git pull --ff-only` 获取更新。在 AI 工具里打开含 `pom.xml` 和 `AGENTS.md` 的仓库根目录。

可以把这段话直接发给公司电脑的 AI：

> 阅读 AGENTS.md、docs/GSCM-AI-HANDOFF.md 和 PROJECT.md。先报告当前分支和提交，区分已通过的生产验收与尚待实单验证的步骤。我在公司电脑接手开发；生产扫码和后台采集仍在原 Mac。请从我指定的业务问题开始，在本机用测试数据验证。如果这次只要求开发或检查，请保持线上服务运行。报价有两次人工确认，最终提交由销售在官方门户执行。

## 接手时生产到了哪一步

| 项目 | 2026-11-30 的已核对状态 |
| --- | --- |
| MateClaw | 已在公司原有 Linux / Docker Compose 环境备份并切换应用，默认工作区 ID 为 1。PostgreSQL 16 迁移 V204、V205、V206 成功。 |
| 人员与技能 | 默认工作区已有「GSCM 销售助理」「GSCM 采购助理」和技能 `gscm-rfq-flow`。工具按当前 MateClaw 用户读取其可见的待办、物料和供应商候选。 |
| 采集 | 原 Mac 上的 adapter 0.5.1 每轮结束后约 5 分钟再查一次。08:04:34 完成官方扫码后的首次完整分页，当前筛选内 50 张、50 个不同的单号与轮次组合、待投递 0。首次只建档，未批量通知历史旧单。50 是那一刻的结果，日后无需与它逐条或按总数相等。 |
| 分配与通知 | 验收时归属规则为 0 条，个人工作台通知已部署。共享账号重新扫码的企业微信或邮件渠道待管理员配置。首张真实新单从通知到采购回传，尚待实际分工和新单验收。 |
| 报价 | 采购回传后，销售可修改并确认报价草稿。再次输入单号进行内部最终授权；销售本人在 GSCM 上传正式附件并点击提交，随后登记门户回执。 |

**下一步业务验收**：默认工作区所有者或管理员打开「询价工作台 → 归属配置」设置真实客户和负责销售，可同时指定采购。精确单号优先于客户全名。销售在「我的订阅」里启用并保存关注条件。等待第一张符合条件的新单，依次核对销售收到通知、确认转采购、采购用 Excel 逐行核价、回传销售及草稿复核。采购可在归属规则、销售默认采购或转交时指定。生产接入配置保留在原服务器和原 Mac；收件人、客户资料、浏览器状态和业务检查点由公司保管。

## 常见任务从哪里改

| 任务 | 源码与说明 |
| --- | --- |
| 改门户分页、读取明细附件、新单监测或登录提醒 | [工作站 adapter 与配置](../integrations/gscm-rfq/README.md)，入口 `cli.mjs`，业务投递与检查点在 `workflow.mjs` |
| 改归属、订阅、状态转换、历史价、通知 | [Java 业务模块](../mateclaw-server/src/main/java/vip/mate/rfq/)，数据库变更需同时覆盖 h2、mysql、kingbase 的 Flyway 迁移 |
| 改工作台、采购 Excel、二次确认 | [Vue 工作台](../mateclaw-ui/src/views/RfqWorkflow/)、[业务 API 客户端](../mateclaw-ui/src/api/rfq.ts) |
| 改数字员工职责或流程技能 | [SKILL.md](../mateclaw-server/src/main/resources/rfq/gscm-rfq-flow/SKILL.md)、[销售模板](../mateclaw-server/src/main/resources/templates/gscm-rfq-sales.json)、[采购模板](../mateclaw-server/src/main/resources/templates/gscm-rfq-buyer.json)。已有工作区的员工与技能由安装器按存在性判断，修改模板后需另核对已有实例。 |
| 核对价格口径、日常操作或部署步骤 | [业务操作指南](../mateclaw-server/src/main/resources/docs/zh/gscm-rfq-workflow.md)、[七页 Word 手册](GSCM询报价操作与部署手册.docx)、[状态和确认机制的设计记录](adr/gscm-rfq-confirmation.md) |

## 在开发电脑验证

工具链为 JDK 21、Maven、Node 22+、pnpm 10。以下命令都从仓库根目录执行。adapter 测试使用测试夹具。开发验证使用本地测试环境，生产接入密钥、浏览器配置与客户文件均无需下载。

```sh
pnpm --dir integrations/gscm-rfq install --frozen-lockfile
pnpm --dir integrations/gscm-rfq test

mvn -v
mvn -pl mateclaw-server -am -Dtest=RfqServiceTest,RfqDeskToolTest -Dsurefire.failIfNoSpecifiedTests=false test

pnpm --dir mateclaw-ui install --frozen-lockfile
pnpm --dir mateclaw-ui test
pnpm --dir mateclaw-ui build
```

交付前按 [AGENTS.md](../AGENTS.md) 运行相应模块的完整检查。上次 adapter 71 项、前端 Vitest 531 项及独立 Node 4 项通过；Java 全量快照构建成功，服务端 6,977 项中跳过 64 项，另验证了最终 RFQ 定向测试和 PostgreSQL 16 升级。上次全仓前端 ESLint 有三项既存问题。

## 生产排查和发布边界

- **页面能开但没有新单**。先确认工作区、归属、销售个人订阅与发布时间筛选。首次基线和已生成的单据不会因修改归属而重新分配。随后看 Mac 采集器的最新巡检时间和待投递数量。
- **需要查 Mac**。工作站用户的 LaunchAgent 名为 `vip.mate.gscm-rfq-workflow`，正常在图形登录后启动。可在该 Mac 的终端运行 `launchctl print "gui/$(id -u)/vip.mate.gscm-rfq-workflow"` 核对状态，并在 `~/.mateclaw/gscm-rfq/station/logs/workstation.err` 查看最近的巡检结果。需要登录时由经办人在该 Mac 的富士康官方窗口扫码。休眠、关机或退出图形登录会暂停巡检。
- **需要查服务器**。用公司已有的 MateClaw 地址访问 `/rfq-workflow`。服务器管理员可查看 `/opt/mateclaw/current` 指向的活动发布、`mateclaw-server` 容器健康情况和 `/opt/mateclaw/releases/before-rfq-*/` 的备份。备份中的 `previous-release` 记录了此前的发布路径。生产配置、备份和扫码依然使用公司的受控渠道。
- **需要发新版**。先在开发机运行对应测试、构建前端再打包服务端，在隔离环境验证升级，再按业务操作指南的发布步骤执行。[离线打包入口与校验方法](../deploy/gscm-rfq/README.md)随源码提供。离线 JAR 补丁绑定确切的旧版 JAR；再次升级须从实际运行的版本制作匹配的补丁。GitHub 交接分支用于协作，当前生产是单独发布的。
