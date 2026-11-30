# 从源码制作 GSCM 离线升级包

适用于已部署的 MateClaw 3.1.0 Linux AMD64 离线环境。构建机需要 Python 3.9+、JDK 21、Maven、Node 22，以及 adapter 的 `package.json` 指定的 pnpm 版本。目录示例中的命令从干净检出的仓库根目录运行。

1. 从目标版本原始镜像取出 `/app/app.jar`，保存为构建输入 `base.jar`。可以从受控镜像副本的临时容器取出。每个目标安装都必须使用与该基线完全相同的 JAR。
2. 按锁文件编译管理控制台、WebChat 和新的可执行 JAR。已有经过验证且包含这些资源的目标 JAR 也可直接作为下一步输入。

   ```sh
   (cd mateclaw-ui && pnpm install --frozen-lockfile && pnpm build)
   (cd mateclaw-webchat && pnpm install --frozen-lockfile && pnpm build)
   mvn -pl mateclaw-server -am package -DskipTests
   ```

3. 生成离线包。将两个路径换成实际的基线 JAR、新版 JAR。输出目录必须尚未存在。

   ```sh
   python3 deploy/gscm-rfq/package.py \
     --base-jar /path/to/base.jar \
     --new-jar mateclaw-server/target/mateclaw-server-3.1.0.jar \
     --output dist/gscm-release
   ```

脚本用 adapter 的锁文件在干净目录安装生产依赖。本地 pnpm store 已缓存全部依赖时，增加 `--offline` 即可断网打包。构建服务器 JAR 所用的前端及 Maven 依赖需要另行缓存。发布脚本会生成补丁，应用到基线并逐字节摘要复核，随后生成工作站运行包、adapter 源码 ZIP、发布手册和校验清单。

输出目录下，`mateclaw-gscm-rfq-0.5.1-linux-amd64.tgz` 和同名 `.sha256` 是传入目标环境的文件。在接收端运行 `sha256sum -c mateclaw-gscm-rfq-0.5.1-linux-amd64.tgz.sha256`。解压后按包内《离线发布说明.md》预置，备份后切换。完整业务操作见随包《询报价工作台操作与部署手册.md》。
