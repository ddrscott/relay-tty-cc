FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl ca-certificates openssh-client procps ripgrep jq \
    fd-find bat less tree \
  && rm -rf /var/lib/apt/lists/* \
  # Debian ships these under dodge-the-namespace names; restore the real ones.
  && ln -s /usr/bin/fdfind /usr/local/bin/fd \
  && ln -s /usr/bin/batcat /usr/local/bin/bat

# relay-tty's postinstall downloads the linux-x64 Rust pty-host binary;
# Claude Code is the agent this whole container exists to run.
RUN npm install -g relay-tty @anthropic-ai/claude-code

# Claude Code refuses --dangerously-skip-permissions as root, so run as a
# regular user.
RUN useradd -m -s /bin/bash dev
COPY --chmod=755 container/entrypoint.sh /entrypoint.sh

USER dev
ENV HOME=/home/dev
WORKDIR /home/dev

ENTRYPOINT ["/entrypoint.sh"]
