# GitLab 发布到 MateClaw 业务机

推送到 GitLab 的 `main` 后，Runner 构建 `server`（含 Web 控制台）和 `searxng` 两个镜像，用提交 SHA 作标签，再通过 SSH 发布到 Linux 业务机。发布使用根目录 [compose.yml](../compose.yml) 和 [镜像覆盖配置](compose.images.yml)，沿用当前三容器部署、端口和挂载。PostgreSQL 16 与业务服务同机。

## 首次接入

1. 在 GitLab 项目启用 Container Registry，保护 `main`。Runner 需能调用 Docker daemon 和 Buildx，执行部署任务的环境需有 OpenSSH 客户端及 tar。Shell executor 使用宿主工具；Docker executor 还需配置可用的构建 daemon。若 Runner 仅接收带标签任务，在 [.gitlab-ci.yml](../.gitlab-ci.yml) 的 `default.tags` 设置其实际标签。
2. 在 Linux 业务机安装 Docker、Compose v2（支持 `up --wait --wait-timeout`）、curl、Python 3、flock 和 GNU coreutils。为部署账号配置 SSH 公钥、Docker 访问权限及部署目录的写权限。为该账号执行一次 `docker login <GitLab Registry 主机[:端口]>`，用带 `read_registry` 权限的 Deploy Token 登录。首次安装还需能拉取 `postgres:16` 或预载该镜像。
3. **已有部署使用原目录。** 在业务机运行以下只读命令。从 `Source` 核实原数据位置，再将 GitLab 变量 `MATECLAW_DEPLOY_ROOT` 指向包含 `volumes/` 的原目录。例如，原挂载是 `/srv/mateclaw/volumes/server_data`，部署根目录就填 `/srv/mateclaw`。保留已有容器供脚本核对，已停止的容器也能检查。若旧容器已删除，先从运维记录确认原挂载。如果旧部署用的是 Docker 命名卷，先备份、迁移到选定目录并验证恢复。

   ```sh
   docker inspect mateclaw-postgres mateclaw-server \
     --format '{{.Name}}{{range .Mounts}}{{println}}{{.Type}} {{.Source}} -> {{.Destination}}{{end}}'
   ```

4. **全新部署**默认使用 `/opt/mateclaw`。例如部署账号为 `deploy`，管理员可以运行 `sudo install -d -m 0750 -o deploy -g deploy /opt/mateclaw`。将生产 `.env` 安全放在部署根目录，权限设为 `0600` 并确保部署账号可读。已有部署继续使用原文件、数据库密码和 JWT 密钥。CI 只上传两份 Compose 配置、发布脚本和 PostgreSQL 初始化脚本。
5. 在生产 `.env` 中，将 `MATECLAW_PUBLIC_BASE_URL` 和 `MATECLAW_CORS_ALLOWED_ORIGINS` 设置为公司部署的实际 HTTPS 地址，例如 `https://mateclaw.example.com`。域名的 HTTPS 网关应转发到业务服务（同机代理可用 `127.0.0.1:18080`）。代理需支持 SSE 和 WebSocket。

## 自定义名称和 Logo

在业务机的部署根目录创建 `branding/`，放入方形 PNG。在同目录的 `.env` 中设置 `BRAND_NAME="你的应用名称"` 和 `BRAND_LOGO_FILE=branding/company-logo.png`。部署支持品牌配置的版本后，后续修改只需在部署根目录执行以下命令，再刷新网页。桌面安装包使用构建电脑上的同名配置和图片。

```sh
docker compose --project-directory "$PWD" --env-file .env --env-file current/images.env \
  -f current/compose.yml -f current/deploy/compose.images.yml up -d --no-deps --no-build --force-recreate mateclaw-server
```

## GitLab CI/CD 变量

| 名称 | 用法 |
| --- | --- |
| `DEPLOY_TARGET` | 部署账号和 Runner 可访问的业务机 SSH 地址，格式为 `deploy@host`。 |
| `SSH_PRIVATE_KEY` | **File** 类型，保存专用部署私钥并保留最后的换行。 |
| `SSH_KNOWN_HOSTS` | **File** 类型，保存从可信渠道核实的业务机 SSH 主机公钥记录，主机名需与 `DEPLOY_TARGET` 一致。 |
| `MATECLAW_DEPLOY_ROOT` | 可选。生产目录，默认 `/opt/mateclaw`。使用无空格的绝对路径。 |
| `TARGET_PLATFORM` | 可选，默认 `linux/amd64`。ARM64 业务机使用 `linux/arm64` 并选用支持该架构的 builder。 |
| `MAVEN_FLAGS` | 可选，构建时使用的 Maven 参数，如 `-Paliyun-first`。Runner 不读取生产 `.env`。 |

将部署凭据设为 Protected，可将作用域限定为 `production`。构建任务使用 GitLab 自动提供的 Registry 凭据。启用 GitLab 的“防止过期部署”可避免较旧的流水线在新版本部署后覆盖它。

## 数据、更新与核验

| 部署根目录下的路径 | 用途 |
| --- | --- |
| `.env` | 由运维管理的生产参数和密钥。 |
| `volumes/postgres_data/` | PostgreSQL 数据，挂载到 `/var/lib/postgresql/data`。 |
| `volumes/server_data/` | 聊天上传、工作空间、默认技能目录等，挂载到 `/app/data`。 |
| `docker/postgres/init/` | PostgreSQL 的固定初始化目录，初始化脚本在空库首次启动时运行。 |
| `releases/<pipeline-id>-<job-id>/`、`current` | 每次发布的配置目录及最近一次通过就绪检查的发布。成功后保存镜像引用和实际镜像 ID。 |

发布前核对已有容器的 Compose 项目和挂载。源目录或挂载类型不符会停止发布。运行且健康的 PostgreSQL 保持原容器；应用与搜索服务按新镜像更新。应用语言接口返回预期的 JSON 后才切换 `current`。

首次成功发布后，可从部署根目录执行以下命令查看状态：

```sh
docker compose --project-directory "$PWD" --env-file .env --env-file current/images.env \
  -f current/compose.yml -f current/deploy/compose.images.yml ps
curl -fsS http://127.0.0.1:18080/api/v1/settings/language
```

发布失败时在业务机查看 `docker logs --tail=100 mateclaw-server` 和对应 GitLab job。就绪检查失败可能发生在新容器启动之后，`current` 仍指向上一次成功发布。升级前备份 PostgreSQL、`volumes/server_data/` 和原密钥，并验证能恢复。Flyway 可能已迁移数据库；回退应用前先确认旧版本兼容当前表结构，否则使用配套备份。
