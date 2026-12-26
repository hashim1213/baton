#!/bin/bash
# Hosts a baton hub on one small Azure server.
#   deploy/azure.sh create    first time
#   deploy/azure.sh update    send the committed code to the existing server
# Needs the Azure CLI, signed in. To remove everything, including all data: az group delete --name baton-rg
set -euo pipefail
cd "$(dirname "$0")/.."
GROUP=${BATON_GROUP:-baton-rg} LOCATION=${BATON_LOCATION:-canadacentral} SIZE=${BATON_SIZE:-Standard_B2pts_v2}
TOKEN_FILE=${BATON_HOME:-$HOME/.baton}/azure-admin-token

if [ "${1:-}" = create ]; then
  mkdir -p "$(dirname "$TOKEN_FILE")"
  [ -s "$TOKEN_FILE" ] || (umask 077; openssl rand -hex 32 > "$TOKEN_FILE")
  az group create -n "$GROUP" -l "$LOCATION" -o none
  # No SSH: only web traffic is let in, and updates go through Azure's run-command.
  az network nsg create -g "$GROUP" -n baton-nsg -o none
  az network nsg rule create -g "$GROUP" --nsg-name baton-nsg -n web --priority 100 --access Allow --protocol Tcp --direction Inbound --destination-port-ranges 80 443 -o none
  KEY=$(mktemp -d); trap 'rm -rf "$KEY"' EXIT
  ssh-keygen -q -t rsa -b 4096 -N '' -C baton -f "$KEY/unused" # Azure insists on a key; it is thrown away
  az vm create -g "$GROUP" -n baton-hub --size "$SIZE" --image Canonical:ubuntu-24_04-lts:server-arm64:latest \
    --admin-username azureuser --ssh-key-values "$KEY/unused.pub" --nsg baton-nsg --public-ip-sku Standard \
    --public-ip-address baton-ip --public-ip-address-dns-name "baton-$(openssl rand -hex 4)" --storage-sku StandardSSD_LRS \
    --os-disk-delete-option Delete --nic-delete-option Delete --data-disk-sizes-gb 32 --data-disk-delete-option Detach -o none
elif [ "${1:-}" != update ]; then sed -n '2,5p' "$0"; exit 1; fi

HOST=$(az network public-ip show -g "$GROUP" -n baton-ip --query dnsSettings.fqdn -o tsv)
HASH=$(printf %s "$(cat "$TOKEN_FILE")" | shasum -a 256 | cut -d' ' -f1)
SCRIPT=$(mktemp)
CODE=$(git archive HEAD src package.json | gzip -9 | base64) HOST=$HOST HASH=$HASH python3 -I -c '
import os, sys
s = open("deploy/server.sh").read()
for k, v in (("CODE", "CODE"), ("ADMIN_HASH", "HASH"), ("HOST", "HOST")): s = s.replace(f"@@{k}@@", os.environ[v].strip())
open(sys.argv[1], "w").write(s)' "$SCRIPT"
OUT=$(az vm run-command invoke -g "$GROUP" -n baton-hub --command-id RunShellScript --scripts @"$SCRIPT" --query 'value[0].message' -o tsv)
rm -f "$SCRIPT"
case "$OUT" in *DEPLOYED*) ;; *) echo "$OUT"; echo "Deployment failed"; exit 1;; esac
for _ in $(seq 40); do curl -fsS -m 5 "https://$HOST/health" >/dev/null 2>&1 && { echo "https://$HOST"; exit 0; }; sleep 3; done
echo "The server is running but https://$HOST doesn't answer yet; the certificate may still be on its way."; exit 1
