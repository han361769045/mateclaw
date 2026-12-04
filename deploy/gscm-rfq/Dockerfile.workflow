FROM node:22-bookworm-slim

# Bootstrap HTTPS with the stock Node trust roots until Debian's CA bundle is installed.
RUN node -e "require('node:fs').writeFileSync('/tmp/debian-ca.pem', require('node:tls').rootCertificates.join('\\n') + '\\n')" \
    && sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && printf '%s\n' 'Acquire::https::CaInfo "/tmp/debian-ca.pem";' 'Acquire::https::Timeout "25";' 'Acquire::Retries "1";' > /etc/apt/apt.conf.d/90-gscm-bootstrap \
    && apt-get -o APT::Update::Error-Mode=any update \
    && apt-get install -y --no-install-recommends ca-certificates python3-openpyxl python3-pil python3-defusedxml libreoffice-calc fonts-noto-cjk \
    && rm /etc/apt/apt.conf.d/90-gscm-bootstrap /tmp/debian-ca.pem \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /var/lib/gscm-workflow /var/lib/gscm-preferences
ADD gscm-rfq-adapter-0.8.13.tgz /opt/gscm-workflow/
WORKDIR /opt/gscm-workflow/gscm-rfq
USER node
ENTRYPOINT ["node", "quote-workflow.mjs"]
