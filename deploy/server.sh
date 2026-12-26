#!/bin/bash
# Runs on the server, as root, for both first setup and updates. azure.sh fills in the @@ values.
set -euo pipefail
NODE=22.23.1
NODE_SHA=0294e8b915ab75f92c7513d2fcb830ae06e10684e6c603e99a87dbf8835389c1

# Data disk: formatted only if it is blank.
DISK=$(readlink -f /dev/disk/azure/scsi1/lun0 || true)
[ -b "$DISK" ] || DISK=$(readlink -f /dev/disk/azure/data/by-lun/0)
[ -n "$(blkid -o value -s TYPE "$DISK" || true)" ] || mkfs.ext4 -q "$DISK"
mkdir -p /var/lib/baton
grep -q ' /var/lib/baton ' /etc/fstab || echo "UUID=$(blkid -o value -s UUID "$DISK") /var/lib/baton ext4 defaults,nofail,x-systemd.device-timeout=30 0 2" >> /etc/fstab
systemctl daemon-reload
mountpoint -q /var/lib/baton || mount /var/lib/baton

if ! command -v caddy >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get -o DPkg::Lock::Timeout=300 update -q
  apt-get -o DPkg::Lock::Timeout=300 install -qy caddy xz-utils
fi
if [ "$(/opt/node/bin/node --version 2>/dev/null || true)" != "v$NODE" ]; then
  curl -fsSL "https://nodejs.org/dist/v$NODE/node-v$NODE-linux-arm64.tar.xz" -o /tmp/node.tar.xz
  echo "$NODE_SHA  /tmp/node.tar.xz" | sha256sum -c --quiet
  rm -rf /opt/node && mkdir /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 && rm /tmp/node.tar.xz
fi
id baton >/dev/null 2>&1 || useradd --system --home-dir /var/lib/baton --shell /usr/sbin/nologin baton
chown baton:baton /var/lib/baton && chmod 700 /var/lib/baton

rm -rf /opt/baton.new && mkdir /opt/baton.new
base64 -d <<'CODE' | tar -xz -C /opt/baton.new
@@CODE@@
CODE
rm -rf /opt/baton && mv /opt/baton.new /opt/baton && chown -R root:root /opt/baton

cat > /etc/systemd/system/baton.service <<'UNIT'
[Unit]
Description=Baton hub
After=network-online.target
RequiresMountsFor=/var/lib/baton
ConditionPathIsMountPoint=/var/lib/baton
[Service]
User=baton
Environment=BATON_HOME=/var/lib/baton/hub BATON_ADMIN_TOKEN_SHA256=@@ADMIN_HASH@@
ExecStart=/opt/node/bin/node --disable-warning=ExperimentalWarning /opt/baton/src/cli.js serve --port 7777
Restart=always
RestartSec=2
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
ReadWritePaths=/var/lib/baton
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/caddy/Caddyfile <<'CADDY'
@@HOST@@ {
	request_body {
		max_size 33MB
	}
	reverse_proxy 127.0.0.1:7777
}
CADDY
systemctl daemon-reload
systemctl enable -q baton caddy
systemctl restart baton
systemctl reload-or-restart caddy
for i in $(seq 20); do curl -fsS http://127.0.0.1:7777/health && echo " DEPLOYED" && exit 0; sleep 1; done
journalctl -u baton -n 30 --no-pager; exit 1
