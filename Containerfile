# vLab Portal on Linux: Node 24 (web portal) + PowerShell 7 with VCF.PowerCLI and NetApp.ONTAP (engine).
# Built on the host by install.sh / update.sh:  podman build -t vlab-portal .
# Settings, logins and the database stay outside the image: config.json, data/ and catalog/ are mounted.
FROM registry.access.redhat.com/ubi9/ubi

RUN curl -sSL -o /tmp/ms.rpm https://packages.microsoft.com/config/rhel/9/packages-microsoft-prod.rpm \
 && rpm -i /tmp/ms.rpm && rm -f /tmp/ms.rpm \
 && dnf module enable -y nodejs:24 \
 && dnf install -y powershell nodejs npm \
 && dnf clean all

RUN pwsh -NoProfile -Command "\$ProgressPreference = 'SilentlyContinue'; \
    Install-Module -Name VCF.PowerCLI -Scope AllUsers -Force -AllowClobber -Repository PSGallery; \
    Install-Module -Name NetApp.ONTAP -Scope AllUsers -Force -AllowClobber -Repository PSGallery; \
    Import-Module VMware.VimAutomation.Core -WarningAction SilentlyContinue; \
    \$null = Set-PowerCLIConfiguration -Scope AllUsers -ParticipateInCEIP \$false -InvalidCertificateAction Ignore -DisplayDeprecationWarnings \$false -Confirm:\$false"

WORKDIR /portal
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --loglevel=error
COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY ps ./ps
COPY linux ./linux

# plain-text PowerShell errors: they go into the portal's job logs and status line
ENV NO_COLOR=1
EXPOSE 8090
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
