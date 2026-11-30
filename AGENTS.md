# MateClaw 开发指南

MateClaw 是可自部署的多用户 AI 助手平台。服务端把模型、工具、知识库和消息渠道接入同一工作空间，通过 Web 控制台、嵌入式聊天组件和桌面端提供服务。

GSCM 询报价任务请先读[公司电脑与 AI 交接](docs/GSCM-AI-HANDOFF.md)，其中记录默认工作区、实际运行采集的 Mac 和下一步业务验收。

## 模块与技术栈

| 路径 | 职责 |
| --- | --- |
| `pom.xml`、`mateclaw-server/` | 根 POM 管理 Java 21 的 Maven 模块与依赖版本。服务端使用 Spring Boot 4、Spring AI 2、AgentScope 2、MyBatis-Plus 和 Flyway，打包为可执行 JAR。 |
| `mateclaw-plugin-api/` | 宿主与插件共享的 Java 接口。插件以 `provided` 引用 API，避免将宿主库打入插件 JAR。 |
| `mateclaw-plugin-sample/`、`mateclaw-plugin-search-sample/`、`mateclaw-plugin-mem0/` | 插件示例、搜索示例及 Mem0 集成。 |
| `mateclaw-ui/` | Vue 3、TypeScript、Pinia、Element Plus 管理控制台，使用 Vite 构建。 |
| `mateclaw-webchat/`、`mateclaw-desktop/` | 前者是可嵌入网页的 TypeScript 聊天组件，后者是支持本地和远程服务端的 Electron 桌面应用。 |
| `docker-compose.yml`、`docker/` | Compose 编排应用、PostgreSQL 16 与 SearXNG，宿主端口 18080。源码开发默认使用 H2，也支持 MySQL 和按需安装驱动的 KingbaseES。 |

## 本地开发命令

Java 命令从仓库根目录运行，先用 `mvn -v` 确认 Maven 使用 JDK 21。三个前端包分别安装依赖。README 的快速开始使用 npm，仓库跟踪的是各包的 `pnpm-lock.yaml`，Docker 构建使用 Node 22 和 pnpm 10，以下命令采用相同工具链。

| 工作目录 | 操作 | 命令 |
| --- | --- | --- |
| 根目录 | 首次启动前安装父 POM 和插件 API | `mvn -pl mateclaw-plugin-api -am install -DskipTests` |
| 根目录 | 测试所有 Java 模块 | `mvn test` |
| 根目录 | 打包服务端及其依赖模块 | `mvn -pl mateclaw-server -am package -DskipTests`（测试单独运行） |
| 各前端包 | 按锁文件安装 | `pnpm install --frozen-lockfile` |
| `mateclaw-ui/` | 启动控制台 | `pnpm dev --host 127.0.0.1`（5173，API 代理到 18088） |
| `mateclaw-ui/` | 测试 | `pnpm test`；独立的 Node 测试用 `node --experimental-strip-types --test test/*.test.ts` |
| `mateclaw-ui/` | 只读 Lint | `pnpm exec eslint src` 和 `pnpm lint:precision`。`pnpm lint` 会自动修改源码。 |
| `mateclaw-ui/`、`mateclaw-desktop/` | 类型检查、构建 | 单独检查用 `pnpm exec vue-tsc --noEmit`。`pnpm build` 包含类型检查。 |
| `mateclaw-webchat/` | 类型检查、构建 | `pnpm exec tsc --noEmit`、`pnpm build` |
| `mateclaw-desktop/` | 桌面脚本测试 | `node --test scripts/__tests__/*.test.*` |

启动后端前，按 `README_zh.md` 的「快速开始」生成并导出本地 `JWT_SECRET`。在同一终端从根目录运行以下命令，固定 H2 数据库与工作空间的位置，避免误用模块目录下的另一份数据库。

```sh
SPRING_DATASOURCE_URL="jdbc:h2:file:$PWD/data/mateclaw;MODE=MySQL;DATABASE_TO_LOWER=TRUE;CASE_INSENSITIVE_IDENTIFIERS=TRUE" \
MATECLAW_WORKSPACE_SANDBOX_ROOT="$PWD/data/workspace" \
mvn -pl mateclaw-server spring-boot:run
```

带 Web 界面的 JAR 要先构建控制台，再按需构建 WebChat，最后运行 Maven 打包。控制台构建会清空 `mateclaw-server/src/main/resources/static/`，WebChat 随后向其中复制组件。该目录为生成物，修改对应前端包的源码。

## 架构与交付检查

- 数据库结构变更在 `mateclaw-server/src/main/resources/db/migration/` 的 `h2/`、`mysql/`、`kingbase/` 三处添加同版本的 Flyway 迁移。PostgreSQL 与 KingbaseES 共用最后一套。保留已发布迁移的校验和，用空库和旧库副本分别验证首次初始化与升级。
- 工具回调实现显式覆盖 `call(String, ToolContext)`，委托时传递原上下文以保留调用者身份。`CronJobRunner` 的数据库事务放在 `CronJobLifecycleService`，避免在模型调用期间占用连接。两条规则由 `ToolCallbackToolContextForwardArchTest` 检查。
- 控制台将后端 Snowflake ID 作为字符串传递，避免 `Number()`、`parseInt()` 和数值输入绑定造成精度丢失。共享状态通过 Pinia action 更新。新增界面文案同步修改 `mateclaw-ui/src/i18n/locales/` 下的中英文资源。
- Java 行为变更在对应模块补回归测试，交付前运行 Maven 测试。插件 API 变更还要验证示例插件在宿主中能加载、注册并调用。
- 控制台改动运行两套前端测试、只读 Lint 和构建。WebChat 改动运行类型检查和构建。桌面端改动运行构建，涉及脚本时加跑 Node 测试。纯文档改动核对涉及的路径、命令及工作目录。

## 安全与工作约定

- 配置示例取自 `.env.example`。保留本机已有的 JWT 密钥，至少 32 个 UTF-8 字节。避免将真实环境文件、密钥、令牌、用户数据库、工作空间内容或含凭据的日志复制到提交、测试夹具或回复中。
- 外部数据库集成测试使用专用、可丢弃的空库；升级验证使用备份副本。禁止将测试连接指向生产库或含用户数据的数据库。仓库未列出其他禁连环境或开发者禁读目录。
- Java 依赖版本沿用根 POM 的管理方式。前端依赖变更同步更新所在包的 pnpm 锁文件。仓库未规定依赖审批流程或代理自动提交策略。需要提交时采用 Conventional Commits 格式 `type(scope): description`，详见[贡献指南](mateclaw-server/src/main/resources/docs/zh/contributing.md)。

## 文档维护

- 进度记入根目录 `PROJECT.md`，重要架构决策记入 `docs/adr/`；两处在首次记录时创建。
- 用户可见变化记入根目录 `CHANGELOG.md`。功能、端点、配置变化同步更新 `mateclaw-server/src/main/resources/docs/en/` 和 `mateclaw-server/src/main/resources/docs/zh/` 的相关页面。贡献指南提到的根目录文档站构建命令在当前仓库没有对应入口。
