# 独立部署 GSCM Adapter

Adapter 在有图形桌面的独立主机或销售电脑上运行。MateClaw 使用现有 MCP 配置发起调用。个人模式按销售隔离 Chrome 会话，提供询价列表和物料明细只读查询。

## 打包和安装

构建机使用 Python 3.11+、Node.js 22+ 和锁文件对应的 pnpm。从仓库根目录构建。

```sh
python3 deploy/gscm-rfq/package.py --output dist/gscm-rfq-adapter-0.6.0
```

依赖已缓存在 pnpm store 时可加 `--offline`。在部署机器验证 SHA-256 后解包。运行包包含 Node 依赖，部署端需要 Node 22+、Google Chrome 和可操作的图形桌面。

```sh
shasum -a 256 -c gscm-rfq-adapter-0.6.0.tgz.sha256
tar -xzf gscm-rfq-adapter-0.6.0.tgz
```

在部署机器用 `personal.env.example` 为每位销售建立仅运行账号可读的环境文件。核对 MateClaw 用户 ID 与 GSCM 登录账号，配置身份转发的受众和公钥。MateClaw 的现有 MCP 管理使用 stdio，工作目录设为解包后的 `gscm-rfq`，命令和参数如下。

```sh
node --env-file=/etc/gscm-rfq/sales.env cli.mjs personal-mcp
```

MateClaw 与图形桌面在不同机器时，用受控 stdio 通道在远端桌面账号下启动这条命令，配置与账号绑定的 MCP 工具访问权。销售首次在官方窗口登录并按提示完成验证。先验收本人查单和其他用户被拒绝，再核对分页、物料和个人登录提醒。服务端关浏览器后以 `refresh_token` 续期仍待验证。共享账号模式和完整配置见 [Adapter 文档](../../integrations/gscm-rfq/README.md)。

## 用 Docker 常驻并接入 MateClaw 聊天

部署目录需要 `Dockerfile.http`、`Dockerfile.http.dockerignore`、`compose.http.yml`、`start-http-container.sh`、适配器的 `cli.mjs`、`mcp.mjs`、`mcp-http.mjs`、`portal-identity.mjs`，以及本机已构建的 `gscm-adapter:0.6.0` 基础镜像。构建派生镜像时从 Debian 软件源安装用于首次登录的 x11vnc。

1. 创建 `sales.env`，权限设为 `0600`，填写已核对的 MateClaw 用户 ID 和 `GSCM_AUDIENCE`。GSCM 绑定使用核对过的租户 ID 和用户 ID，或已有验证记录中的加盐账号指纹。用 `openssl rand -hex 32` 生成 `GSCM_HTTP_SECRET`。将 MateClaw 身份签名公钥放在同目录的 `mateclaw-public.pem`。在 `.env` 中填写 `MATECLAW_DOCKER_NETWORK`，使用 MateClaw 服务端已经加入、可访问门户的 Docker 网络。确认本机登录转发端口 `15900` 可用，或设置 `GSCM_LOGIN_PORT`。
2. 运行 `docker compose -p gscm-pilot -f compose.http.yml up --build -d`。等待容器状态变为 `healthy`。Chrome 目录在 `profile` 数据卷里，Adapter 随 Docker 常驻。
3. 将 Adapter MCP 服务名加入 MateClaw 已有的签名身份转发配置，保留现有受众和密钥配置。没有启用签名身份转发的环境需要配置后重启 MateClaw。用管理界面添加同名 MCP 服务，选 `streamable_http`，地址 `http://gscm-adapter:8765/mcp`，请求头 `Authorization` 值为 `Bearer ` 加同一个 `GSCM_HTTP_SECRET`。工具仅分配给对应销售助理，Adapter 仍逐次校验调用人的签名身份。
4. 销售用绑定的 MateClaw 用户进入销售助理聊天并说“打开 GSCM 登录页”。使用下方临时 VNC，销售在容器的官方 Chrome 窗口完成登录和二次验证，进入「厂商报价」。断开 VNC，关闭部署用的 SSH 会话，用同一销售账号在聊天里说“查我在 GSCM 里的询价单”。在门户核对一张单号；有需要时继续查该单的只读物料明细。用另一位销售的身份核对拒绝结果。

启动一次临时登录会话时，在服务器上用 Docker 执行下列命令。第一条会交互式要求输入临时密码，第二条在 VNC 客户端断开后退出。MCP 不映射宿主机端口，VNC 的宿主机端口只监听回环地址。

```sh
docker compose -p gscm-pilot -f compose.http.yml exec gscm-adapter \
  x11vnc -storepasswd /tmp/gscm-vnc.pass
docker compose -p gscm-pilot -f compose.http.yml exec -d gscm-adapter \
  x11vnc -display :99 -auth /tmp/gscm-xauthority -rfbport 5900 -once -timeout 300 \
  -rfbauth /tmp/gscm-vnc.pass -o /tmp/gscm-vnc.log
```

销售从本机用受控 SSH 转发服务器的登录端口，再用 VNC 客户端打开 `vnc://127.0.0.1:15900`。转发命令中的远端 `15900` 与实际 `GSCM_LOGIN_PORT` 对应。

```sh
ssh -N -L 127.0.0.1:15900:127.0.0.1:15900 <已授权的服务器SSH账号和地址>
```

## 0.8.9 服务端 API 直查

使用 0.8.9 版构建文件时，用 `package.py` 打包 0.8.9。将生成的 `gscm-rfq-adapter-0.8.9.tgz` 与对应的 `Dockerfile.api` 和 `Dockerfile.api.dockerignore` 放在同一构建目录，运行 `docker build -f Dockerfile.api -t gscm-adapter-api:0.8.9 .`。镜像入口直接运行 `personal-api-mcp-http`。

`compose.api.yml` 使用独立授权数据卷，以 UID 1000 运行。准备只供运维读取的 `api.env`、MateClaw 签名公钥 `mateclaw-public.pem` 和由 UID 1000 读取的 `api-vault.key`。授权及查询配置见 [Adapter 文档](../../integrations/gscm-rfq/README.md#服务端-api-直查模式)。网页授权时，HTTPS 代理只映射 GSCM 已登记的回调路径到宿主回环端口 `18766`，MateClaw 从共享 Docker 网络访问 `http://gscm-api:8765/mcp`。

101 已构建 0.8.9 直查镜像，并在隔离容器核对授权回调、刷新、厂商报价的默认条件、分页和物料明细。生产使用 0.8.11 网页查询。

## 0.8.11 单容器网页授权

单容器使用同一个网关和按销售隔离的 Linux 子进程。每位销售使用独立的系统 UID、Chrome 配置目录、X 显示和 MCP 工作进程。远程画面经私有 Unix 套接字送到网页，容器没有 VNC 监听端口。MateClaw 继续使用现有 MCP、签名用户身份和销售助理。

容器独占挂载的浏览器数据卷。更新或重启后，受监督的工作进程会在首次打开浏览器前回收旧 Chrome 临时锁，保留登录资料。

销售点击一次性登录链接即打开新浏览器窗口，新窗口使用独立的 Chrome 配置和 Linux UID。Adapter 在官方响应中核对当前账号与预配置的绑定，匹配后才切换查单使用的浏览器，并关闭登录网页的远程画面。取消、超时或账号不符时保留原浏览器会话。

首次自助绑定时，Adapter 等待销售在原 MateClaw 聊天获取确认链接。链接仅可在这次完成 GSCM 登录的浏览器中使用。确认后 Adapter 将账号对应关系保存在私有数据卷的 `sales-bindings.json`，并启用查单。已绑定的 GSCM 账号不能再绑定给另一位 MateClaw 用户。

重复请求登录或绑定时，Adapter 先核对当前会话。门户状态未就绪时保留当前窗口，远端画面断线后可用原浏览器刷新恢复。登录后若停留在可识别的门户首页，Adapter 会尝试打开「厂商报价」。

登录页面默认使用简体中文。登录有效时，可在聊天连续查询列表和物料明细。列表沿用门户默认发布时间条件，并接受单号、询价人、发布时间、截止时间、询价范围、询价状态、报价状态、当前轮次报价状态、品名和料号。已知单号的历史明细可补充发布时间范围。

在已有 `gscm-adapter:0.7.0` 基础镜像的主机，从 `Dockerfile.single`、`Dockerfile.single.dockerignore`、`start-http-container.sh`、`start-single-container.sh`、`chrome-login-policy.json` 和用 `package.py` 生成的 `gscm-rfq-adapter-0.8.11.tgz` 构建 `gscm-adapter:0.8.11`。部署目录使用 `compose.single.yml`，另提供这些文件。

- `.env` 填写 `MATECLAW_DOCKER_NETWORK`，需要时用 `GSCM_LOGIN_PORT` 覆盖默认回环端口 `18765`。
- `adapter.env` 填写 `GSCM_LOGIN_ORIGIN`、`GSCM_AUDIENCE` 和现有 `GSCM_HTTP_SECRET`。文件由运维保管，权限 `0600`。
- `mateclaw-public.pem` 是与现有身份签名私钥配对的公钥。
- `bindings/sales.json` 可写为 `[]`，销售自行绑定。已有运维配置可以继续使用 `single-bindings.example.json` 的格式。设置 `GSCM_SELF_ENROLLMENT=false` 可关闭新自助绑定。

运行 `docker compose -p gscm-single-080 -f compose.single.yml up -d --wait --no-build`。HTTPS 网关继续转发 `/gscm-login/` 和 WebSocket 到 Adapter 的网页登录端口。MateClaw 中原 MCP 服务的目标设为 `http://gscm-single:8765/mcp`，保留受众和请求头，刷新后确认发现四个工具。使用下方销售步骤做首单验收。

修改运维配置的静态绑定时，在宿主机用临时文件写好完整列表，再原子替换 `bindings/sales.json`。Adapter 会在几秒内加载配置并启停对应的私有子进程。重复绑定或格式错误会保留上一份有效配置。自助绑定使用私有数据卷中的记录，部署时须保留数据卷。

新版单容器以 GSCM 官方身份响应中的登录账号绑定销售。现有自助绑定需用旧记录对应的公司成功登录一次，由 Adapter 升级记录并继续使用原有浏览器数据卷。运维静态绑定可在核对实际账号后改用 `account`。旧记录升级后开放新增绑定，防止同一 GSCM 账号跨租户重复登记。升级切换前备份 `sales-bindings.json`，供恢复旧镜像时使用。

销售在聊天说「切换 GSCM 公司」，从登录页的 GSCM 官方列表点选公司，再点「使用当前公司」。确认后回聊天说「把当前公司设为默认」，助理从本轮查单的 GSCM 身份数据保存，无需用户填写名称或 ID。下次授权时，Adapter 在能识别保存的公司选项时尝试自动选择，用户也可以在登录页按提示选择。只有 GSCM 身份确认处于所选租户，才会启用该查询会话。

## 0.7.0 分容器部署与销售验收

MateClaw 继续使用同一个 Streamable HTTP MCP。独立网关核验 MateClaw 签名的用户身份，再把查单和明细交给该销售自己的 Docker worker。每个 worker 有独立的浏览器、图形显示、服务密钥和持久卷。门户账号和绑定不一致时无法通过聊天查询。网页端口和 MCP 端口彼此独立，销售登录入口只代理 `/gscm-login/`，支持 HTTPS 和 WebSocket。

### 运维部署

1. 从仓库根目录运行 `python3 deploy/gscm-rfq/package.py --output dist/gscm-rfq-adapter-0.7.0`。在构建目录放入打包的 `gscm-rfq-adapter-0.7.0.tgz`、`Dockerfile.gateway`、`Dockerfile.gateway.dockerignore`、`chrome-login-policy.json` 和 `configure-gateway.py`。在已有 `gscm-adapter:0.6.0-http` 的主机上运行 `docker build -f Dockerfile.gateway -t gscm-adapter:0.7.0 .`。
2. 从 `gateway-settings.example.json` 创建仅运维可读的 `settings.json`，填写 HTTPS 站点源、现有 MCP 访问密钥和每位销售已核验的绑定。MateClaw 用户 ID、GSCM 租户 ID、GSCM 用户 ID 均使用原始字符串。已验证的历史加盐指纹可使用 `proof` 字段代替两项 GSCM ID。使用 `python3 configure-gateway.py settings.json mateclaw-public.pem runtime` 生成部署文件。
3. 运行 `docker compose -p gscm-web-070 -f runtime/compose.json up -d --wait --no-build`。在销售可访问的 HTTPS 网关配置 `nginx-gateway.location.conf` 对应的路由。HTTPS 网关与 Adapter 在不同主机时，为代理回环地址建立受信任的私有通道。验收 `/gscm-login/` 返回 GSCM 登录页、未持有授权会话的 `/gscm-login/state` 返回 HTTP 401，以及登录会话可通过 WebSocket 打开图形窗口。
4. 用 MateClaw 的 MCP 管理将现有服务 URL 改为 `http://gscm-web-gateway:8765/mcp`，保留服务名称、身份签名受众和请求头。刷新连接并确认发现 4 个 GSCM 工具。为默认工作区的销售助理增加 `gscm_verify_login` 绑定，保留三个原工具和其他已有绑定。

新增销售时使用 `--previous runtime/workers.json` 生成新配置，然后从新的配置目录运行同一 Compose 项目。未变更的绑定沿用原来的 worker 密钥和数据卷；换绑 GSCM 账号会使用新的浏览器卷。移除销售时用 `--remove-orphans` 停止原 worker，并保留原数据卷供既有保留策略处理。

### 销售验收

给销售助理绑定 [gscm-rfq-flow 技能](skills/gscm-rfq-flow/SKILL.md) 的网页版内容。将 `gscm_open_login` 的完整 MCP 工具名称加入 MateClaw 已有的 `mateclaw.mcp.return-direct.tools` 配置，使登录链接由工具直接返回。旧聊天可能保留曾加载的工作台技能和进度，更新后在新的销售助理聊天中验收。

1. 用已绑定的 MateClaw 账号找「GSCM 销售助理」，说「查我的 GSCM 询价」。首次使用时点击「登录 GSCM」。
2. 在 GSCM 官方窗口完成登录和二次认证。Adapter 会从识别出的已登录门户页面自动打开「厂商报价」。首次登录按网页提示回原聊天发送「绑定当前 GSCM 账号」，在同一浏览器打开助理返回的确认链接。登录确认后，浏览器允许时会自动关页。若页签仍显示「GSCM 登录已确认」，可关闭页签并回聊天查单。旧的 0.7.0 分容器版本仍按网页提示在原聊天确认八位码后打开官方窗口。
3. 回到聊天让助理返回一张真实询价的单号、状态和物料，再发起一次列表查询。Adapter 会在原浏览器标签页返回「厂商报价」，读取本次查询结果。用另一位已绑定销售登录各自账号，核对其能查询自己的单，并尝试用第一位销售独有的单号查询，预期无法返回明细。首次通过网页完成具体 GSCM 二次认证和容器重启后恢复会话都需要在现场验收。

要粘贴账号或密码，先点击官方窗口中的对应输入框，再点网页顶部「粘贴到输入框」或使用 Ctrl+V、⌘V。粘贴仅支持单行可打印 ASCII 字符，遇到其他字符时请在官方输入框手动输入。授权页会将用户主动粘贴的文本通过现有远端键盘通道送到当前输入框。

## 已装旧工作台的 PostgreSQL

旧版应用已经在库里执行过 V204、V205、V206 时，直接换到撤除工作台的程序会触发 Flyway 校验问题。新装空库直接走 MateClaw 正常部署。

旧环境切换前，停止旧工作台采集与旧应用并备份 PostgreSQL 和应用数据。先在备份恢复出的独立数据库演练下列脚本和新版启动，然后在批准的维护窗口对已确认的目标库执行。

```sh
psql -d '<已确认的旧版 PostgreSQL 连接>' -f deploy/gscm-rfq/remove-legacy-workbench-postgres.sql
```

脚本检查版本号和旧迁移文件名，然后在一个事务中删除 5 张旧工作台表、旧工具及其绑定，以及 3 条对应的 Flyway 记录。删除表会清除旧询价、报价、通知、订阅和归属历史，该数据由切换前的备份留存。脚本保留员工、已上传技能、聊天和其他业务表。已存在的销售或采购助理需要在切换时核对提示词和技能是否还引用旧工具。

## 聊天协作服务

待试点版本使用现有个人 GSCM 浏览器 Adapter 0.8.12，并独立运行 `gscm-workflow:0.1.0`。认证与查单仍由浏览器容器负责。协作服务保存个人设置、询价草稿、采购回价、销售价格和正式文件。销售与采购的技能在 `skills/`。现有 Teams 可用于脱敏 AI 演练，真人派单及文件权限按协作服务的用户和单据核对。

### 101 隔离试点

1. 先按计划发布 UI。GSCM 授权及文件入口由聊天打开新页签，桌面端沿用 Electron 的系统浏览器处理。入口如果使用其他 HTTPS 域名，在构建前设置 `VITE_GSCM_LOGIN_ORIGIN` 为其精确 origin。用 Web、macOS 和 Windows 检查回到原聊天重查。
2. 在独立部署目录使用现有 `package.py` 输出锁定依赖的 `gscm-rfq-adapter-0.8.12.tgz`。使用 `docker build --progress=plain -f Dockerfile.workflow -t gscm-workflow:0.1.0 .` 和 `docker build -f Dockerfile.single -t gscm-adapter:0.8.12 .` 构建。试点 Compose 配置独立项目名、MCP 服务名、环回端口和 `GSCM_PREFERENCES_VOLUME`。使用独立测试数据卷和独立复制的配置。生产切换前备份协作库和偏好卷，保留 0.8.11 镜像及原浏览器绑定、数据卷。
3. 把 `workflow.env.example` 复制为权限 0600 的 `workflow.env`。生成工作流 MCP 和文件密钥，各使用独立的随机值。把 `GSCM_SOURCE_MCP` 指向同 Docker 私网中的查询 Adapter，并填入该 Adapter 的私有 HTTP 密钥。配置真实 SMTP 与发件地址，试点采用测试收件箱。将现有签名公钥放在 `mateclaw-public.pem`。将模板示例复制为 `workflow-config/workflow.json`，只登记默认工作区的实际用户 ID，并为指定采购登记公司邮箱。
4. 先用 `docker compose -f compose.workflow.yml up -d` 初始化协作服务和偏好卷。再用 `docker compose -f compose.single.yml -f compose.preferences.yml up -d` 接入只读偏好卷。两个镜像的服务用户均为 UID 1000。文件入口可由浏览器 Adapter 走现有 HTTPS 域名代理到私网协作服务。反代若仅转发登录路径，可使用示例单独转发 `/gscm-files/`，协作文件监听默认宿主回环端口为 18767。两个 MCP 入口仅供 MateClaw 私网使用。MCP 服务默认内部端口分别是浏览器 8765 和协作 8770。
5. 在默认工作区登记 Streamable HTTP 协作 MCP `http://gscm-workflow:8770/mcp`，提供其专用 HTTP Bearer。浏览器 Adapter 与协作 MCP 均启用现有 MateClaw 签名身份转发，将二者的签名 audience 配成同一个 `GSCM_AUDIENCE`，因为协作服务需要以同一销售身份从浏览器 Adapter 读取核实后的单据。两个入口仍用各自不同的 HTTP Bearer。销售助理绑定销售技能、既有查单工具及适用协作工具。采购助理仅绑定采购技能和协作工具 `gscm_cases`、`gscm_case`、`gscm_set_prices`、`gscm_submit_buyer_prices`、`gscm_price_file_link`、`gscm_confirm_file_link`。
6. 在「安全 → 工具防护」为实际注册名对应的 `gscm_confirm_handoff` 和 `gscm_confirm_quote` 各建一条精确工具规则，匹配参数 `"caseId"\s*:`，裁决为 `NEEDS_APPROVAL`。按实际目录复制带 MCP 前缀和校验后缀的完整工具名，从自动放行授权中排除这两个工具。用试点账号分别核对未授权、拒绝和批准后执行的结果，再设置 `GSCM_ENABLE_APPROVED_ACTIONS=true` 启用派单及用章。公司 SMTP 的不确定回执由管理员核对，重复确认不会重复发送邮件。
7. 用户在聊天打开独立文件入口，用网页上的短时码在原聊天确认。该入口用同一登录用户的签名及 HttpOnly 会话核对访问，工作簿绑定用户、草稿版本及模板。录价和文件完成后回聊天查询最新版本。源代码核对表明原生聊天附件可供内置文档提取，但缺少可由该外部 MCP 验证的原始附件授权，首版统一使用独立入口。

### 统一模板登记

把经批准的 `.xlsx` 文件放在只读挂载的 `workflow-config/assets/`。三个用途的名字和映射见示例，分别为销售录价、供应商询价／回价、正式客户报价。每份模板留一个可复制、无合并的物料原型行。抬头、说明、页尾和汇总放在该原型行以外。用字面占位内容和样式，运行时按映射替换，物料区域按行数扩展，页尾位置随之变动。文件使用一个可见工作表并清除历史数据和公式。内部录价文件会额外带一个很隐藏的校验页。行号、料号按文本写入，模板可让客户或采购原样保留行号及只读列。税率用百分数，税别列填含税／未税。

由公司授权经办人登记生产 PNG 章及有权用章的销售，保留模板和章的确切版本。映射包含正式引用编号、客户、税费合计、盖章位置和 Letter 打印区域。独立容器用 openpyxl 填表、嵌章，再由 LibreOffice 从同一个 Excel 生成 PDF。服务固定审批时的价格和模板摘要，只在两份文件均成功生成后提供下载。重新登记模板时应升级版本，并留存旧资产和配置以便原版失败重试。用真实公司模板对照验收一行、多行、多页、税金额、页眉页脚及印章位置。

### 验收命令

在 `integrations/gscm-rfq/` 运行 `node --test *.test.mjs`。安装 openpyxl、Pillow、pypdf 并提供 LibreOffice 的环境可设置 `GSCM_TEST_PYTHON` 和 `GSCM_WORKFLOW_SOFFICE`，让同一套测试实际完成 XLSX 上传往返及带测试章的多页 PDF。生产试点按方案核对两位销售的默认筛选与一次性覆盖，用同一模拟询价分别走直接报价和采购回价。启用公司模板和印章前，用测试模板及测试邮箱确认文件权限以及审批批准和拒绝两种结果。
