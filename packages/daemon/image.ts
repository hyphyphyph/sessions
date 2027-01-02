import { createHash } from 'node:crypto'

/**
 * The image of the boxes. Each machine builds it from this text alone, so there is no registry to sign in to and nothing to copy next to it.
 * A box runs as the daemon's user, whatever number that has, without root and with a mount over /home/agent. So what needs root is installed here, and nothing here may be in the home.
 * The agents are not in it: the daemon mounts them from the machine, in the version its user has. Neither is a browser: Playwright wants exactly its own one, and gets it without root.
 * No heredocs: Podman before 5 does not know them everywhere.
 */
export const CONTAINERFILE = String.raw`
FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv
FROM docker.io/library/node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
ENV DEBIAN_FRONTEND=noninteractive
# The gh of Debian is too old for what GitHub offers today. The last two lines are what Chromium needs, and fonts for most scripts and emoji.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/github.gpg && chmod 644 /etc/apt/keyrings/github.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/github.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github.list \
  && apt-get update && apt-get install -y --no-install-recommends \
    git git-lfs openssh-client gh gnupg jq ripgrep fd-find less file tree nano wget rsync zip unzip xz-utils bzip2 zstd openssl tzdata \
    procps psmisc iproute2 iputils-ping dnsutils netcat-openbsd bubblewrap \
    build-essential pkg-config libssl-dev zlib1g-dev python3 python3-dev python3-venv python3-pip sqlite3 postgresql-client \
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
    libfontconfig1 libfreetype6 fonts-liberation fonts-noto-color-emoji fonts-wqy-zenhei fonts-ipafont-gothic fonts-freefont-ttf \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd && git lfs install --system && git config --system init.defaultBranch main \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/*
COPY --from=uv /uv /uvx /usr/local/bin/
# Podman enters the user of a box into /etc/passwd, unless the number is taken: node has 1000, which most people have, and ssh would look in its home.
RUN npm install -g --no-audit --no-fund pnpm@12.29.0 && rm -rf /root/.npm /root/.cache /tmp/* && userdel -r node && install -d -m 777 /home/agent
# What an agent installs goes to its home: npm -g, pip, uv tool, pnpm add -g, cargo. Debian's pip refuses that without the last variable.
ENV HOME=/home/agent LANG=C.UTF-8 SHELL=/bin/bash EDITOR=nano PAGER=less \
  PATH=/home/agent/.local/bin:/home/agent/.local/share/pnpm/bin:/home/agent/.local/share/pnpm:/home/agent/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  NPM_CONFIG_PREFIX=/home/agent/.local PNPM_HOME=/home/agent/.local/share/pnpm NPM_CONFIG_UPDATE_NOTIFIER=false PIP_BREAK_SYSTEM_PACKAGES=1
# A login shell sets PATH anew, and agents start one to learn it.
RUN echo "export PATH=$PATH" > /etc/profile.d/box.sh
WORKDIR /home/agent
CMD ["sleep", "infinity"]
`.trimStart()
/** Another text is another image. */
export const imageTag = () => 'localhost/jibjarb-box:' + createHash('sha256').update(CONTAINERFILE).digest('hex').slice(0, 12)
