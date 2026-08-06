FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl ca-certificates openssh-client procps ripgrep jq \
    fd-find bat less tree vim sqlite3 zip unzip build-essential zsh \
  && rm -rf /var/lib/apt/lists/* \
  # Debian ships these under dodge-the-namespace names; restore the real ones.
  && ln -s /usr/bin/fdfind /usr/local/bin/fd \
  && ln -s /usr/bin/batcat /usr/local/bin/bat

# gh CLI — PRs, issues, and CI runs from inside the container. Auth rides
# the same GIT_TOKEN (exported as GH_TOKEN by the entrypoint).
RUN mkdir -p /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
       -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
       > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

# uv for Python tooling — manages its own interpreters, no system python.
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /bin/

# relay-tty's postinstall downloads the linux-x64 Rust pty-host binary.
RUN npm install -g relay-tty

# Claude Code refuses --dangerously-skip-permissions as root, so run as a
# regular user. zsh is the interactive shell.
RUN useradd -m -s /usr/bin/zsh dev
COPY --chmod=755 container/entrypoint.sh /entrypoint.sh

USER dev
ENV HOME=/home/dev
ENV SHELL=/usr/bin/zsh
WORKDIR /home/dev

# A .zshrc must exist or zsh greets every boot with zsh-newuser-install.
RUN printf 'export PATH="$HOME/.local/bin:$PATH"\nPROMPT="%%F{green}%%n@cloudchamber%%f %%1~ %%# "\nsetopt hist_ignore_dups share_history\nHISTFILE=$HOME/.zsh_history\nHISTSIZE=5000\nSAVEHIST=5000\n' > /home/dev/.zshrc

# Claude Code via the native installer, as dev — it lands in ~/.local where
# dev has write access, so auto-update works (the npm -g install under
# root's prefix could never self-update).
RUN curl -fsSL https://claude.ai/install.sh | bash
ENV PATH="/home/dev/.local/bin:${PATH}"

ENTRYPOINT ["/entrypoint.sh"]
