# The machine the E2E suite runs on, as in the e2e job of .github/workflows/verify.yml.
# Built and started by scripts/e2e-docker.mjs.
ARG NODE_VERSION=26
FROM node:${NODE_VERSION}-bookworm-slim AS node

FROM ubuntu:24.04
LABEL papersync=obsidian-e2e
# A display, a window manager, and the libraries Obsidian (Electron) links to.
RUN apt-get update && apt-get install -y --no-install-recommends \
	ca-certificates tzdata xvfb herbstluftwm x11-xserver-utils fonts-liberation \
	libatomic1 libasound2t64 libatk-bridge2.0-0t64 libgbm1 libgtk-3-0t64 libnotify4 libnss3 libsecret-1-0 libxss1 libxtst6 \
	&& rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/ /usr/local/
# Not root: a root user can write to read-only files, and one test needs that it can't.
RUN useradd --create-home e2e && install -d -o e2e /work /work/.obsidian-cache /out
USER e2e
WORKDIR /work
COPY --chown=e2e package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY --chown=e2e . .
RUN npm run build
ENV DISPLAY=:99 LANG=C.UTF-8
ENTRYPOINT ["bash", "test/e2e/docker/start.sh"]
