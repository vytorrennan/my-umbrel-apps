FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV TERM=xterm-256color

# System dependencies: build-essential, git, python3 + pip, curl, unzip, fonts,
# process management (supervisord), QR generation (qrencode), docker CLI,
# terminal editors (vim, nano), and T3's headless browser libraries.
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash-completion \
    build-essential \
    ca-certificates \
    curl \
    docker.io \
    docker-compose-v2 \
    ffmpeg \
    git \
    jq \
    libasound2t64 \
    libatk-bridge2.0-0t64 \
    libatk1.0-0t64 \
    libatspi2.0-0t64 \
    libdbus-1-3 \
    libexpat1 \
    libgbm1 \
    libgl1 \
    libglib2.0-0t64 \
    libnss3 \
    libpulse0 \
    libvulkan1 \
    libx11-6 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    nano \
    procps \
    python3 \
    python3-pip \
    python3-venv \
    python-is-python3 \
    netcat-openbsd \
    openssh-client \
    openjdk-17-jre-headless \
    qrencode \
    sqlite3 \
    sudo \
    supervisor \
    tar \
    unzip \
    vim \
    wget \
    zsh \
    fontconfig \
    fonts-jetbrains-mono \
    && rm -rf /var/lib/apt/lists/*

# Install GitHub CLI from its official apt repository. Authentication is stored
# in /home/developer/.config/gh on the existing persistent home volume.
RUN install -d -m 0755 /etc/apt/keyrings && \
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg && \
    chmod 0644 /etc/apt/keyrings/githubcli-archive-keyring.gpg && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list && \
    apt-get update && apt-get install -y --no-install-recommends gh && \
    rm -rf /var/lib/apt/lists/*

# Install JetBrains Mono Nerd Font
RUN mkdir -p /usr/local/share/fonts/JetBrainsMono && \
    curl -fsSL https://github.com/ryanoasis/nerd-fonts/releases/download/v3.2.1/JetBrainsMono.zip -o /tmp/jb.zip && \
    unzip -q /tmp/jb.zip -d /usr/local/share/fonts/JetBrainsMono && \
    rm /tmp/jb.zip && \
    fc-cache -f

# Install uv (Python package installer) system-wide
RUN curl -LsSf https://astral.sh/uv/install.sh | sh && \
    cp /root/.local/bin/uv /root/.local/bin/uvx /usr/local/bin/ 2>/dev/null || true

# Install Tailscale
RUN curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg | tee /usr/share/keyrings/tailscale-archive-keyring.gpg > /dev/null && \
    curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.tailscale-keyring.list | tee /etc/apt/sources.list.d/tailscale.list > /dev/null && \
    apt-get update && apt-get install -y --no-install-recommends tailscale && \
    rm -rf /var/lib/apt/lists/*

# Install Antigravity CLI (agy) system-wide
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash || true && \
    cp /root/.local/bin/agy /usr/local/bin/ 2>/dev/null || true

# Non-root developer user (UID 1000, matching the host) with passwordless sudo and docker group
RUN (userdel -r ubuntu 2>/dev/null || true) && \
    useradd -m -s /usr/bin/zsh -u 1000 -G docker developer && \
    echo "developer ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/developer && \
    chmod 0440 /etc/sudoers.d/developer

# Everything user-level runs as developer so files are owned by the non-root user
USER developer
WORKDIR /home/developer

ENV FNM_DIR=/home/developer/.fnm
ENV GH_CONFIG_DIR=/home/developer/.config/gh
ENV ANDROID_HOME=/home/developer/Android/Sdk
ENV PATH=/home/developer/.npm-global/bin:/home/developer/.fnm/aliases/default/bin:/home/developer/.fnm/current/bin:/home/developer/.fnm:/home/developer/.local/bin:/home/developer/Android/Sdk/platform-tools:/usr/local/bin:/usr/bin:/bin

# Install fnm and Node.js LTS, then set it as the default
RUN curl -fsSL https://fnm.vercel.app/install | bash -s -- --install-dir /home/developer/.fnm --skip-shell && \
    /home/developer/.fnm/fnm install --lts && \
    /home/developer/.fnm/fnm default lts-latest && \
    node --version && npm --version

# Install OpenCode, Codex CLI and Claude Code as global npm tools.
# Antigravity CLI (agy) remains available on demand. allow-scripts opts npm 11 into
# running native build scripts and selecting OpenCode's platform binary.
ENV OPENCODE_VERSION=2.1.4
RUN mkdir -p /home/developer/.npm-global && \
    npm config set prefix /home/developer/.npm-global && \
    npm config set allow-scripts=@opencode/cli,@openai/codex,@anthropic-ai/claude-code,node-pty,msgpackr-extract --location=user && \
    npm install -g "@opencode/cli@$OPENCODE_VERSION" @openai/codex @anthropic-ai/claude-code && \
    opencode --version && claude --version

# Install T3 Code with its official installer (nightly track): runtimes go to
# ~/.t3/runtime/versions and ~/.local/bin/t3 points at the active one. Supervisor
# runs it through T3's service launcher so T3 can update itself.
# The installer finds the newest nightly through the GitHub API, which rate-limits
# shared CI runners; take the version from npm's nightly tag instead.
RUN T3CODE_VERSION="$(curl -fsSL https://registry.npmjs.org/-/package/t3/dist-tags | sed -n 's/.*"nightly":"\([^"]*\)".*/\1/p')" && \
    test -n "$T3CODE_VERSION" && \
    curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION="$T3CODE_VERSION" T3CODE_CHANNEL=nightly sh && \
    /home/developer/.local/bin/t3 --version

# Install Antigravity CLI (agy) for the developer user (creates
# ~/.local/bin/agy and ~/.antigravity/bin/run_agy_remote_control.sh)
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash || true

# Install shell config, entrypoint and helpers together to avoid many small layers.
USER root
# Include the BuildKit frontend for building and publishing images from Agent Hub.
RUN apt-get update && apt-get install -y --no-install-recommends docker-buildx && \
    rm -rf /var/lib/apt/lists/*
COPY .zshrc .bashrc ssh_config entrypoint.sh scripts/ /tmp/agent-hub-build/
COPY scripts/codex-window-starter.py /usr/local/lib/agent-hub/codex-window-starter.py
COPY --chmod=644 scripts/agent-hub-opencode-server.py /usr/local/bin/agent-hub-opencode-server
COPY --chmod=755 scripts/agent-hub-provider-npm.py /usr/local/lib/agent-hub/provider-bin/npm
COPY --chmod=755 scripts/skills-sync.py /usr/local/bin/skills-sync
COPY --chmod=755 scripts/adb-phone-forward.py /usr/local/bin/adb-phone-forward
RUN install -o developer -g developer -m 644 /tmp/agent-hub-build/.zshrc /home/developer/.zshrc && \
    install -o developer -g developer -m 644 /tmp/agent-hub-build/.bashrc /home/developer/.bashrc && \
    install -D -m 644 /tmp/agent-hub-build/ssh_config /etc/ssh/ssh_config.d/50-agent-hub.conf && \
    install -d -o developer -g developer /home/developer/Projects && \
    install -m 755 /tmp/agent-hub-build/entrypoint.sh /entrypoint.sh && \
    for helper in pair-t3 set-lan-host agent-hub-info codex-ssd-guard agent-hub-opencode-v2 adb-phone adb-phone-link; do \
      install -m 755 "/tmp/agent-hub-build/$helper.sh" "/usr/local/bin/$helper"; \
    done && \
    rm -rf /tmp/agent-hub-build

EXPOSE 3773 4096

ENTRYPOINT ["/entrypoint.sh"]

# Keep stable Tailscale updates and the running daemon aligned under Supervisor.
COPY --chmod=755 scripts/agent-hub-tailscale-maintenance.py /usr/local/bin/agent-hub-tailscale-maintenance
