#
# AionUi Agent Hub — WebUI 镜像 (linux/arm64)
#
# 打包流程遵循上游 CI（`.github/workflows/pack-web-cli.yml`）：
#   bun install -> electron-vite build (renderer) -> scripts/pack-web-cli.js
# `pack-web-cli.js` 产出自包含 tarball，内含：
#   - aionui-web      (bun 编译的独立二进制，打包了运行时与依赖)
#   - bundled-aioncore/linux-arm64/aioncore
#   - static/         (renderer SPA)

# ---- Official skills -------------------------------------------------------
# Docker expands local tar archives during ADD, so neither this stage nor the
# runtime image needs xz-utils. Keep the archive out of the final image layer.
ARG NODE_BUILDER_IMAGE=node:22.23.1-trixie@sha256:3145536027ca5268e24654f7efebf1dbdd684cda3708324e6c53f4ad61af8710
ARG NODE_RUNTIME_IMAGE=node:22.23.1-trixie-slim@sha256:e6d9a389d34ff9678438af985c9913fbd1eb6ed36e80fea56644f4b4f6dd70ba
FROM ${NODE_RUNTIME_IMAGE} AS official-skills
WORKDIR /opt/agent-hub/builtin-skills-hub

ADD docker/agent-hub/official-skills.tar.xz ./
COPY docker/agent-hub/auto-inject/ ./auto-inject/
# Opt-in channel file-send skill (see `channel-file-send/SKILL.md`). It must live
# at the hub root, not under auto-inject/: the channel layer enables it per
# conversation via `preset_enabled_skills`, and auto-inject would leak it into
# every conversation.
COPY docker/agent-hub/channel-file-send/ ./channel-file-send/

# 92 vendored official skills + 1 fork-owned channel-file-send.
RUN set -eu; \
    official_count=0; \
    for skill_dir in */; do \
      skill_name="${skill_dir%/}"; \
      if [ "$skill_name" = "auto-inject" ]; then continue; fi; \
      if [ ! -f "${skill_dir}SKILL.md" ]; then \
        echo "Missing SKILL.md in official skill: $skill_name" >&2; \
        exit 1; \
      fi; \
      official_count=$((official_count + 1)); \
    done; \
    test "$official_count" -eq 93; \
    test "$(find auto-inject -mindepth 2 -maxdepth 2 -type f -name SKILL.md | wc -l)" -eq 7; \
    test -z "$(find . -type l -print -quit)"

# ---- Builder ---------------------------------------------------------------
# 固定 Node 22.23.1 与镜像 digest，避免可变标签漂移到 ARM64 上会触发
# SIGILL 的 Node 22.23.2 构件。trixie 的 glibc 2.41 也满足 aioncore 要求。
FROM ${NODE_BUILDER_IMAGE} AS builder
WORKDIR /app

# npmjs.org 在部分网络下极慢（实测 ~130 KB/s，npmmirror ~5 MB/s）。
# bun 会读取 npm 配置，故一处设置同时覆盖 `npm install -g` 与 `bun install`。
RUN npm config set registry https://registry.npmmirror.com
ENV npm_config_registry=https://registry.npmmirror.com

ARG BUN_VERSION=1.3.14
RUN npm install -g bun@${BUN_VERSION}

# CI=true 使 postinstall.js 跳过 `electron-builder install-app-deps` 纯 renderer 构建不需要 Electron 原生模块重建。
ENV CI=true
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
ENV NODE_OPTIONS=--max-old-space-size=8192
# 降级 renderer JS 以兼容 macOS 12 / Safari 15 WebKit（不支持 `static { }` 块）。
ENV AIONUI_RENDERER_TARGET=safari15

# 先拷贝 workspace 清单给 `bun install` 做层缓存，源码变动不会使其失效。
COPY package.json bun.lock ./
COPY patches/ ./patches/
COPY packages/desktop/package.json ./packages/desktop/
COPY packages/shared-scripts/package.json ./packages/shared-scripts/
COPY packages/web-cli/package.json ./packages/web-cli/
COPY packages/web-host/package.json ./packages/web-host/
# postinstall.js 必须在 install 时存在（CI=true 时是空操作，但仍需可加载）。
COPY scripts/postinstall.js ./scripts/postinstall.js
RUN bun install --frozen-lockfile

COPY . .

# Optional offline backend input must match the pinned release. Copy it aside
# before prepareAioncore clears its output directory. CLI packages remain image-owned.
ARG AIONUI_USE_SEEDED_AIONCORE_BUNDLE=0
RUN if [ "$AIONUI_USE_SEEDED_AIONCORE_BUNDLE" = "1" ] \
      && [ -x /app/resources/bundled-aioncore/linux-arm64/aioncore ] \
      && [ -d /app/resources/bundled-aioncore/linux-arm64/managed-resources ]; then \
      node -e 'const expected=require("./package.json").aioncoreVersion; const manifest=require("./resources/bundled-aioncore/linux-arm64/manifest.json"); if(manifest.version!==expected) throw new Error("Seeded AionCore version mismatch: "+manifest.version+" != "+expected)' && \
      mkdir -p /opt && \
      cp -a /app/resources/bundled-aioncore/linux-arm64 /opt/aioncore-linux-arm64-bundle && \
      echo "Seeded aioncore bundle at /opt/aioncore-linux-arm64-bundle"; \
    else \
      echo "No seeded aioncore bundle (will download + prepare)"; \
    fi
ENV AIONUI_BACKEND_LOCAL_BUNDLE_DIR=/opt/aioncore-linux-arm64-bundle

# 1) 构建 desktop renderer -> out/renderer（供 web-cli 使用的静态 SPA）
RUN bunx electron-vite build --config packages/desktop/electron.vite.config.ts

# 2) 打包 linux-arm64 的 web-cli tarball（会下载 linux-arm64 的 aioncore）
#    若 GitHub 下载 aioncore 触发限流，通过 --build-arg 传 GH_TOKEN。
#    aioncore 默认取 helixlife-ai/AionCore（含通道媒体传输的 v0.2.3）；
#    需要回到上游时传 --build-arg AIONUI_BACKEND_REPO=iOfficeAI/AionCore。
ARG AIONUI_BACKEND_REPO=helixlife-ai/AionCore
ENV AIONUI_BACKEND_REPO=${AIONUI_BACKEND_REPO}
ARG GH_TOKEN
RUN PACK_PLATFORM=linux PACK_ARCH=arm64 GH_TOKEN=${GH_TOKEN} node scripts/pack-web-cli.js

# 3) 解压 tarball 到 /out/aionui-web
RUN mkdir -p /out && tar -xzf dist-web-cli/aionui-web-*-linux-arm64.tar.gz -C /out

# ---- Runtime ---------------------------------------------------------------
# 运行时与构建阶段使用同一 Node 补丁版本，并固定多架构镜像 digest。
# Node 仍是必需依赖：Codex 等 ACP CLI 通过 node shebang 启动。
FROM ${NODE_RUNTIME_IMAGE} AS runtime
WORKDIR /app

# npmjs.org 在部分网络下极慢；全局切换为 npmmirror，覆盖本阶段的两处 npm install。
RUN npm config set registry https://registry.npmmirror.com
ENV npm_config_registry=https://registry.npmmirror.com

# libicu76 与 ca-certificates：officecli 预览与 HTTPS 调用。
# python3/pip + poppler-utils：Agent Hub 技能运行时依赖，一体机网络不可靠故构建期打入。
# officecli 运行时自动安装常失败，故构建期打入 /usr/local/bin 便于 aioncore PATH 查找。
# Debian 官方源（deb.debian.org）在部分网络下不可达；换成清华镜像再装包。
# 保持 http:// —— slim 镜像此时还没有 ca-certificates，https 会因证书校验失败。
RUN set -eux; \
    sed -i 's|http://deb.debian.org/debian|http://mirrors.tuna.tsinghua.edu.cn/debian|g; s|http://deb.debian.org/debian-security|http://mirrors.tuna.tsinghua.edu.cn/debian-security|g' \
      /etc/apt/sources.list.d/debian.sources; \
    apt-get update && apt-get install -y --no-install-recommends \
      libicu76 ca-certificates bash \
      python3 python3-pip poppler-utils \
    && ln -sf /usr/bin/python3 /usr/bin/python \
    && python3 --version \
    && command -v pdftotext \
    && rm -rf /var/lib/apt/lists/*

# officecli：运行时自动安装常失败，构建期装入 /usr/local/bin。厂商脚本用 curl，
# 而本网络下 curl 连 d.officecli.ai 会被 TLS 重置（Node fetch 正常），故走自带的
# node 安装器（镜像/仓库双源回退 + SHA-256 校验）。此时 libicu76 已就绪，
# 安装器末尾的 `officecli --version` 才能执行。
COPY docker/agent-hub/deployment/install-officecli.mjs /tmp/install-officecli.mjs
RUN node /tmp/install-officecli.mjs /usr/local/bin/officecli \
    && rm -f /tmp/install-officecli.mjs

# 允许 root 运行时 pip install（trixie 启用 PEP 668，否则拒绝系统级安装）。
# 清华源：一体机通常无法访问 pypi.org；技能脚本首用时会补装依赖。
RUN mkdir -p /root/.config/pip \
    && printf '[global]\nbreak-system-packages = true\nindex-url = https://pypi.tuna.tsinghua.edu.cn/simple\n' \
      > /root/.config/pip/pip.conf

# 全局安装 Claude Code + Codex，使 aioncore 启动时能在 PATH 上自动探测到
# 若不锁版本，每次重建都会使该层失效，即任何应用更新都会强迫用户重拉 600MB。
# 升级 CLI 时显式修改这些 ARG。
# Pin official stable releases; validate their contracts against AionCore v0.2.2.
ARG CLAUDE_CODE_VERSION=2.1.287
ARG CODEX_VERSION=0.162.1
RUN npm install -g --unsafe-perm \
      @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
      @openai/codex@${CODEX_VERSION} \
    && claude --version | grep -F "${CLAUDE_CODE_VERSION}" \
    && codex --version | grep -F "${CODEX_VERSION}" \
    && npm cache clean --force

# 禁止Claude Code 自更新
ENV DISABLE_AUTOUPDATER=1

# Studio 历史导入工具(Agent Hub 扩展)。容器启动时由 compose command 调用,
# 从 happy server 拉取并解密该设备 SN 的 Studio 历史会话,导入 aionui-backend.db。
# tweetnacl 装在脚本同级 node_modules,供 ESM import 解析。
COPY scripts/studio-history-import/ /opt/studio-import/
RUN cd /opt/studio-import && npm install --omit=dev tweetnacl && npm cache clean --force

# 一体机全量更新只同步 docker-compose.yaml 到设备 —— 不含 aio_deploy/ 下的其它文件。
# 把 Codex catalog、官方技能与 entrypoint 助手打进镜像，compose 即可直接调用。
COPY docker/agent-hub/codex-model-catalog.json /etc/agent-hub/codex-model-catalog.json
COPY docker/agent-hub/models/ /etc/agent-hub/models/
COPY packages/desktop/src/renderer/components/agent/StudioModelSelector/models.json /etc/agent-hub/models/models.json
COPY docker/agent-hub/js/ /etc/agent-hub/js/
COPY docker/agent-hub/codex/ /etc/agent-hub/codex/
COPY docker/agent-hub/otel/ /etc/agent-hub/otel/

# auto-inject skills are vendored from AionCore v0.2.2, including the new
# conversation-create and session-message tools, plus fork-owned workstation-task.
COPY --from=official-skills /opt/agent-hub/builtin-skills-hub/ /etc/agent-hub/builtin-skills-hub/
RUN chmod 755 /etc/agent-hub/builtin-skills-hub/auto-inject/workstation-task/cli/workstation-cli.mjs \
    && ln -sf /etc/agent-hub/builtin-skills-hub/auto-inject/workstation-task/cli/workstation-cli.mjs /usr/local/bin/workstation-cli \
    && workstation-cli --version

# ARM64 Node 运行时回归检查：v0.2.12 曾在 Dirent 遍历和两个周期任务中
# 触发 SIGILL（退出码 132）。让问题在构建阶段失败，而不是发布后才暴露。
RUN test "$(node --version)" = "v22.23.1" \
    && mkdir -p /tmp/agent-hub-smoke/data/conversations/codex-temp-smoke \
    && node -e \
      'const fs=require("fs"); const entries=fs.readdirSync("/tmp/agent-hub-smoke/data",{withFileTypes:true}); if(!entries.some((entry)=>entry.isDirectory())) process.exit(1)' \
    && node /etc/agent-hub/js/trust-codex-projects.js \
      /tmp/agent-hub-smoke/config.toml \
    && rm -rf /tmp/agent-hub-smoke

COPY --from=builder /out/aionui-web/bundled-aioncore /app/aionui-web/bundled-aioncore
COPY --chmod=755 --from=builder /out/aionui-web/aionui-web /app/aionui-web/aionui-web
COPY --from=builder /out/aionui-web/package.json /app/aionui-web/package.json
COPY --from=builder /out/aionui-web/static /app/aionui-web/static

ENV AIONUI_PORT=25808
ENV AIONUI_DATA_DIR=/data
ENV AIONUI_ALLOW_REMOTE=1
ENV AIONUI_BUILTIN_SKILLS_PATH=/etc/agent-hub/builtin-skills-hub
ENV WORKSTATION_BASE_URL=https://newidea-workstation-dev.jova.bio
VOLUME ["/data"]
EXPOSE 25808

CMD ["/app/aionui-web/aionui-web", "start"]
