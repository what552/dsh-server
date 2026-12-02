FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54

# Bootstrap HTTPS on the slim image before apt installs the system CA bundle.
RUN mkdir -p /etc/ssl/certs \
    && node -e 'process.stdout.write(require("node:tls").rootCertificates.join("\n") + "\n")' > /etc/ssl/certs/ca-certificates.crt \
    && sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        bubblewrap ca-certificates git curl jq ripgrep zip unzip \
        python3 python-is-python3 python3-venv python3-reportlab \
        chromium chromium-sandbox poppler-utils \
        pandoc libreoffice-writer libreoffice-impress libreoffice-calc \
        fontconfig fonts-liberation fonts-noto-cjk libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0 \
    && rm -rf /var/lib/apt/lists/*

# Binary wheels keep WeasyPrint's render-time dependencies separate from the system Python.
RUN python3 -m venv /opt/harness-pdf \
    && /opt/harness-pdf/bin/pip install --no-cache-dir --only-binary=:all: weasyprint==70.0 \
    && ln -s /opt/harness-pdf/bin/weasyprint /usr/local/bin/weasyprint

RUN npm install --global --no-audit --no-fund --cache /tmp/harness-npm-cache @deepseek-ai/dsh@0.2.2-rc.5 pnpm@11.28.5 \
    && rm -rf /tmp/harness-npm-cache

ENV DSH_CLI=/usr/local/bin/dsh
WORKDIR /workspace
