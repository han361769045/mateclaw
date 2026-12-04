# GSCM 询价单查询

GSCM Adapter 通过 MateClaw 现有的 MCP 接入，运行在有 Google Chrome 和图形桌面的独立主机或用户桌面。个人模式按每位销售的 GSCM 账号读取询价。共享模式使用管理员配置的分工，从同一门户账号中筛选指定销售的询价。

## 经办人先在工作站试跑

工作站需要 Google Chrome、Node.js 22 或更新版本及 pnpm。用运行适配器的操作系统账号，从 MateClaw 仓库根目录执行以下命令。如果使用交付 ZIP，在解压后的 `gscm-rfq` 文件夹打开终端，从 `pnpm install` 这一步开始。

```sh
cd integrations/gscm-rfq
pnpm install --frozen-lockfile
pnpm start
```

1. 由可信的本机经办人在弹出的 Chrome 窗口完成公司门户的登录、扫码及页面要求的验证。
2. 回到终端输入 `q` 并回车。适配器会从已识别的简体中文门户首页打开「销售协同 → 客户询价 → 厂商报价」，也可以先手动打开这个列表。门户在查询时发出 `GET /mmcloud-rfq/bid/info/page`。适配器读取该次响应中的记录（`data.records`）和分页信息，并用当前筛选的总数（`data.total`）核对读取范围。
3. 每次查询最多读取 5 页。需要查看更多记录时，可以在门户选择较大的每页条数再查询。只有核对了当前筛选的全部分页，且不同询价单号的数量与总数一致时，结果才标为完整（`all`）。只读到部分记录时，请以结果提示的范围为准。**本机终端显示共享账号在已读页面上的全部单据**，供受信任的经办人核对。
4. 工作站终端输入 `d <询价单号>` 可读取单据明细。请先让该单号出现在「厂商报价」当前列表页，或打开该单据的只读明细。终端按物料行显示料号、品名、规格、数量及单位。客户附件保存在工作站账号的 `~/Downloads/GSCM询价/<询价单号>/客户附件/`。终端会列出下载路径、未能解析的附件引用和下载失败情况。
5. 日常查询时让适配器和已登录的标签页保持打开。门户要求重新验证时，任一已配置的销售或经办人都可以接续登录。终端中输入 `r` 可将门户窗口调回前台，输入 `x` 会退出适配器并关闭其浏览器。

终端与 MCP 复用同一专用 Chrome 目录，默认是当前系统账号主目录下的 `.mateclaw/gscm-rfq/portal-profile/`。建议用同一系统账号运行两种模式。需要改路径时，将两者的 `GSCM_PROFILE_DIR` 都设为同一个绝对路径，适配器会在其中创建 `portal-profile/`。同一时刻只运行一种模式。要从终端切换到 MCP，先退出终端模式。门户将访问令牌和刷新令牌放在当前标签页的 `sessionStorage`。同一专用目录可以保留浏览器持久化数据，但重开标签页或切换运行模式后，门户可能再次要求扫码。

## 个人销售 Adapter

每位销售在自己的操作系统账号和图形桌面下运行一份个人 Adapter。管理员核对该销售的 MateClaw 用户 ID 和 GSCM 登录账号，配置成固定绑定。个人模式使用单独的 Chrome 目录及会话巡检状态，适用于 GSCM 门户已按个人账号分配可见范围的情形。

在 MateClaw 的现有 MCP 管理里配置 stdio，命令为工作站的 Node 22+，参数为 `["cli.mjs", "personal-mcp"]`，工作目录为本适配器目录。MateClaw 与销售桌面不在同一台机器时，沿用公司已有的受控 stdio 通道，使进程在销售本人有权访问的图形桌面账号下运行。

| 环境变量 | 用途 |
| --- | --- |
| `GSCM_PERSONAL_OWNER` | 此实例唯一允许的 MateClaw 签名用户 ID，对应签名令牌的 `sub` |
| `GSCM_PERSONAL_ACCOUNT` | 浏览器模式的 GSCM 登录账号，填写经官网身份响应核对的 `data.user.account` 原始字符串。历史配置仍支持原租户与用户 ID 或历史指纹 |
| `GSCM_AUDIENCE`、`GSCM_PUBLIC_KEY_FILE` | 每个 MCP 服务使用与 MateClaw 身份转发一致的独立受众和验证公钥 |
| `GSCM_PROFILE_DIR` | 可选的私有配置根目录，个人 Chrome 配置位于按用户区分的子目录 |
| `GSCM_PERSONAL_MAIL_TO` | 可选，由管理员核验的销售个人公司邮箱。配置后使用现有 `GSCM_SMTP_*` 和 `GSCM_MAIL_FROM` 发送重验提醒 |

销售在 MateClaw 对助理说「打开 GSCM 登录页」，在自己的工作站 Chrome 窗口完成官方登录和二次验证，再打开「厂商报价」。`gscm_list_inquiries` 返回该个人账号可见的询价和分页范围，`gscm_open_inquiry` 返回该单的只读物料行。Adapter 从官方页面正常收到的身份响应核对绑定，身份缺失、页面换会话或账号不匹配时停止返回询价。切换账号完成登录后，可保留在询价页面并刷新一次，让门户重新获取当前身份。

个人模式的授权依赖门户管理的 Chrome 会话。需要重新认证时，由对应销售在官方窗口完成。独立 API 客户端的令牌保存和续期需有可供该客户端使用的授权流程。共享查询使用 `mcp` 模式。使用独立运行包时，可从 `personal.env.example` 创建每位销售的环境文件，并在调用命令中用 Node 的 `--env-file` 读取。

### 网页查询中的聊天筛选

打开 GSCM 登录时，专用 Chrome 使用简体中文语言环境，Adapter 会尝试在官网登录页选择「中文简体」。在已经核实当前账号的门户标签页，Adapter 会导航到「厂商报价」。需要重新登录、二次验证或处理未完成的编辑时，工具会返回对应状态。

`gscm_list_inquiries` 的 `filters` 支持询价单号、询价人、发布时间、截止时间、询价范围、询价页签、报价状态、当前轮次报价状态、品名和料号。条件可以组合，日期按北京时间传入，支持 `YYYY-MM-DD` 和 `YYYY-MM-DD HH:mm:ss`。询价范围和状态以当前账号及页签实际提供的选项为准。Adapter 将条件写入门户的搜索控件，核对官网请求中的条件，并在分页时继续使用同一组条件。下一次发起普通查询会恢复该标签页先前的筛选设置。

列表结果的 `inquirer` 来自厂商报价返回的询价人姓名。销售助理默认显示「询价人」列，姓名缺失时显示「未返回」。

`gscm_open_inquiry` 以完整单号定位物料明细，并沿用最近一次搜索的发布时间范围。查较早的单据时，可在 `filters` 提供 `publishedFrom` 和 `publishedTo`。列表和明细通过同一个已核实的门户会话连续查询。

### 本地验证服务端 API 直查

`node cli.mjs verify-direct-api` 通过标准输入接收一枚获授权用于 GSCM API 的访问令牌，直接向 GSCM 发出一次只读列表请求。标准输出仅包含状态、页码、条数和总数。授权头默认采用 `Authorization: Bearer` 供验证使用，实际格式以经确认的 GSCM API 授权为准。已确认使用专用授权头时，可设置 `GSCM_API_TOKEN_HEADER` 和 `GSCM_API_TOKEN_PREFIX`。本地验证入口使用模拟响应通过测试，实际发令牌、企业环境下的直查与续期仍待验证。

### 服务端 API 直查模式

`node cli.mjs personal-api-mcp-http` 提供签名用户隔离的只读 MCP。经办人在受支持的 OAuth 授权页面完成登录和验证后，Adapter 通过授权码和 PKCE 换取令牌。也可通过 `node cli.mjs import-api-authorization` 从受控的授权来源导入包含 `access_token` 和 `refresh_token` 的 JSON。解析器支持标准 OAuth 响应和 GSCM 成功响应的 `data` 层。Adapter 用 GSCM 的账号接口核对绑定，加密保存令牌，并在过期后续期。两种入口均已用模拟 GSCM 响应验证。

| 配置 | 用途 |
| --- | --- |
| `GSCM_PERSONAL_OWNER`、`GSCM_PERSONAL_TENANT_ID`、`GSCM_PERSONAL_ACCOUNT_ID` | 复用已核实的 MateClaw 用户和 GSCM 账号绑定。历史绑定位可使用 `GSCM_PERSONAL_IDENTITY_PROOF`。 |
| `GSCM_API_AUTH_DIR`、`GSCM_API_KEY_FILE` | 私有授权目录以及独立保存的加密密钥文件。目录权限 `0700`。密钥文件含 64 个十六进制字符，权限 `0600`。 |
| `GSCM_API_OAUTH_TOKEN_URL`、`GSCM_API_OAUTH_CLIENT_ID` | 已授权客户端的令牌端点和客户端标识。固有机密客户端可配置 `GSCM_API_OAUTH_CLIENT_SECRET`，用 `client_secret_basic` 完成认证。 |
| `GSCM_API_OAUTH_AUTHORIZATION_URL`、`GSCM_API_OAUTH_REDIRECT_URI`、`GSCM_API_OAUTH_SCOPE` | 使用浏览器授权链接时，提供官方授权端点、已登记的 HTTPS 回调地址及获准范围（如有）。仅将回调路径通过 HTTPS 代理到 Adapter。 |
| `GSCM_API_QUERY_MAPPING` | 可选覆盖，默认使用厂商报价网页已核对的字段。自定义 `filters` 将查询条件映射到服务端参数，`order` 配置服务端排序参数，`detailId` 指定列表记录的明细 ID 字段。 |

HTTP 与签名身份配置沿用 `personal-mcp-http`。直查模式按厂商报价页使用单号、询价人、发布时间、截止日期和物料字段，默认发布时间从北京时间前一个月零点到次日零点。Adapter 核对各页发布时间顺序，并用列表的 `inquiryBillNo` 定位明细。生产使用仍需验证真实账号的直查授权、续期和公司上下文。已上线的网页登录版本走浏览器查询路径。

## 让销售在 MateClaw 中查询共享门户

1. 管理员在工作站创建访问配置文件，例如 `/srv/gscm/access.json`，将示例替换为实际 MateClaw 用户 ID、客户全名和询价单号。将文件设为适配器可读、仅管理员可修改。

   ```json
   {
     "loginOperators": ["42"],
     "sales": {
       "41": {
         "customers": ["演练客户甲"],
         "inquiryNumbers": ["DEMO-001"]
       }
     }
   }
   ```

   `sales` 中的每位销售都能打开登录窗口。可选的 `loginOperators` 允许额外经办人维护登录。如还需要查询权限，将其另列入 `sales`。

   每次调用都会读取配置。按询价单号匹配的分配优先于客户规则。客户仅由一人负责时可填客户全名。同一客户由多位销售负责时，省略该客户全名，逐人分配准确的询价单号。同一客户规则或同一询价单号只能分给一人。

2. 在 MateClaw 的 MCP 管理中添加一个服务，例如 `gscm-rfq`。传输选 `stdio`，命令填 Node 可执行文件绝对路径，参数填 `["cli.mjs", "mcp"]`，工作目录填本适配器目录绝对路径。stdio 由 MateClaw 服务端启动进程，Chrome 显示在该进程使用的图形桌面。销售可在工作站操作，也可通过公司现有的受控远程桌面连接该工作站。**直接查看 Chrome 时，可见范围由门户共享账号决定。** 适配器会在 MCP 查询结果进入助手前按销售分工筛选单据。

   | MCP 环境变量 | 取值 |
   | --- | --- |
   | `GSCM_ACCESS_FILE` | 管理员维护的上述 JSON 文件的绝对路径 |
   | `GSCM_AUDIENCE` | 本实例唯一的受众，例如 `gscm-rfq` |
   | `GSCM_PUBLIC_KEY_FILE` | 与宿主签名私钥配对的 RS256 公钥 PEM 文件的绝对路径 |
   | `GSCM_AUTO_RENEW` | 默认开启后台会话维护。设为 `false` 可关闭。 |
   | `GSCM_NOTIFY_CHANNEL` | 选择一种提醒方式。默认 `wecom` 发企业微信销售群，`email` 发公司销售组邮箱。 |
   | `GSCM_NOTIFY_WEBHOOK_URL` | 选择 `wecom` 时，由管理员在工作站向适配器进程注入标准群机器人地址。格式示例为 `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=<群机器人密钥>`。 |
   | `GSCM_SMTP_HOST`、`GSCM_SMTP_PORT` | 选择 `email` 时设置公司 SMTP 主机。端口默认 587，465 使用隐式 TLS，其他端口要求 STARTTLS。 |
   | `GSCM_SMTP_USER`、`GSCM_SMTP_PASS` | 邮件服务器要求认证时同时设置账号和密码。 |
   | `GSCM_MAIL_FROM`、`GSCM_MAIL_TO` | 选择 `email` 时设置获准的发件地址和一个销售组邮箱，例如 `gscm@example.invalid` 和 `sales@example.invalid`。 |

3. 将下面的配置合入 MateClaw 服务端，保留已有配置项。服务名要与控制台一致，受众要与 `GSCM_AUDIENCE` 一致。通过 `MCP_IDFWD_PRIVATE_KEY_PEM` 向宿主提供 PKCS#8 签名私钥，再重启宿主使配置生效。已有身份转发签名密钥时沿用其公钥。首次配置时可在宿主的受控密钥目录运行 `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out gscm-private.pem`，再用 `openssl pkey -in gscm-private.pem -pubout -out gscm-public.pem` 导出公钥。私钥只配置给宿主，工作站上的适配器只需公钥。

   ```yaml
   mateclaw:
     mcp:
       identity-forward:
         servers: [gscm-rfq]
         token:
           enabled: true
           issuer: mateclaw
           ttl-seconds: 60
           private-key-pem: ${MCP_IDFWD_PRIVATE_KEY_PEM:}
           audiences:
             gscm-rfq: gscm-rfq
   ```

4. 启用 MCP 并将工具分配给相应数字员工。销售登录 MateClaw Web 控制台，告诉数字员工“查我在 GSCM 里的询价单”，调用 `gscm_list_inquiries`。若提示登录失效，销售可直接说“打开 GSCM 登录页”，调用 `gscm_open_login`，到工作站完成验证后重新查询。多人同时请求登录会激活同一个窗口，保留进行中的验证。上述两个工具均无需业务参数。0.5.0 另提供按单号打开明细的工具，见后文。

### 从中央 MateClaw 启动工作站适配器

若 MateClaw 在另一台服务器或容器中，由运维配置一条连接工作站的受控 stdio 通道。例如，控制台里的命令可设为 `ssh`，参数设为 `["-T", "gscm-workstation", "/opt/gscm/start-mcp"]`。示例中的 SSH 主机别名和启动脚本由运维配置。启动脚本要在工作站已登录的图形桌面账号下运行，在那里设置上述环境变量、切换到适配器目录并执行 `node cli.mjs mcp`。标准输出留给 MCP 协议。用实际服务账号测试“打开登录页”，确认 Chrome 出现在指定工作站的桌面。销售从个人电脑扫码时，使用公司现有的受控远程桌面打开该工作站。

## 保持门户登录与扫码提醒（0.2.0）

首次实际打开共享浏览器后，适配器默认在本机终端或 MCP 进程运行期间每 30 秒查看一次页面状态。检查只观察页面上的登录提示和控件，无需读取登录凭据或查询询价单。约每 50 分钟，若浏览器停留在已识别的只读询价列表，且没有人在填表、没有打开的对话框，适配器会刷新该页，让门户按自己的单点登录（SSO）策略尝试续期。页面状态不明时会保留原页面，实际登录有效期由门户决定。

同一专用浏览器目录已使用过并留有维护状态时，常驻 MCP 重启约 30 秒后会恢复维护。短暂的工具发现连接可以直接结束，无需打开 Chrome。

连续两次确认需要人工登录、两次相隔至少 30 秒时，适配器通过选定的渠道提醒销售扫码。每次只投递到一个渠道。任一已配置的销售或经办人可按指引操作。企业微信的固定文案如下。

> GSCM 共享账号需要重新验证。请一位销售在 MateClaw 中对数字员工说“打开 GSCM 登录页”，然后在适配器所在工作站按门户提示扫码或完成验证，再查询询价单。

消息不含凭据、询价单号或门户链接。机器人或邮件服务器确认接收后，适配器会记住此次提醒，重启后仍可去重。明确发送失败时，5 分钟后才会尝试重发。如果发送中断或回执丢失，适配器会在工作站日志提示经办人核对所选渠道，避免重复通知。确认恢复登录后，下次过期可再次提醒。

企业微信提醒需要配置 `GSCM_NOTIFY_WEBHOOK_URL`。若公司选择邮件，请在工作站向适配器注入上表的 SMTP 和邮箱配置。缺少所选渠道的配置时，员工仍可在工作站人工处理。工作站关机或适配器进程停止期间无法主动提醒。

## 验证范围

可在本机对照门户筛选条件、分页器显示的总数和终端返回的单据，核对结果标注的读取范围。用两个授权范围不同的销售账号分别发起 MCP 查询时，将各自返回的单号与管理员分配表核对。若查询标为部分范围，空结果表示已读页中没有匹配单据。查询依据已登录的 MateClaw Web 用户身份，定时任务没有该身份。
