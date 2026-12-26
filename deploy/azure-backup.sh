#!/bin/bash
# Daily backups of the Azure hub's data disk, kept for 14 days.
#   deploy/azure-backup.sh setup              turn backups on (safe to run again)
#   deploy/azure-backup.sh now                make one now
#   deploy/azure-backup.sh list               show backups
#   deploy/azure-backup.sh restore SNAPSHOT   put the hub back to a backup; the current disk is kept, detached
# Backups live in their own resource group, so deleting the hub's group doesn't delete them.
set -euo pipefail
GROUP=${BATON_GROUP:-baton-rg} LOCATION=${BATON_LOCATION:-canadacentral} BACKUPS=${BATON_BACKUP_GROUP:-baton-backup-rg}
VAULT=baton-vault POLICY=daily-14-days VM=baton-hub
DP="az dataprotection"
export AZURE_CORE_ONLY_SHOW_ERRORS=true

data_disk() { az vm show -g "$GROUP" -n $VM --query "storageProfile.dataDisks[?lun==\`0\`].managedDisk.id | [0]" -o tsv; }
instance_for() { $DP backup-instance list -g "$BACKUPS" --vault-name $VAULT --query "[?properties.dataSourceInfo.resourceID=='$1'].name | [0]" -o tsv; }
on_server() { az vm run-command invoke -g "$GROUP" -n $VM --command-id RunShellScript --scripts "$1" --query 'value[0].message' -o tsv; }

setup() {
  local disk vault tmp principal
  disk=$(data_disk)
  az extension show -n dataprotection -o none 2>/dev/null || az extension add -n dataprotection
  az provider register -n Microsoft.DataProtection --wait
  az group create -n "$BACKUPS" -l "$LOCATION" -o none
  $DP backup-vault show -g "$BACKUPS" --vault-name $VAULT -o none 2>/dev/null || $DP backup-vault create -g "$BACKUPS" --vault-name $VAULT -l "$LOCATION" \
    --type SystemAssigned --storage-settings datastore-type=VaultStore type=LocallyRedundant --soft-delete-state AlwaysOn --retention-duration-in-days 14 -o none
  tmp=$(mktemp -d)
  if ! $DP backup-policy show -g "$BACKUPS" --vault-name $VAULT -n $POLICY -o none 2>/dev/null; then
    $DP backup-policy get-default-policy-template --datasource-type AzureDisk -o json | python3 -I -c '
import json, sys
p = json.load(sys.stdin)
for r in p["policyRules"]:
    if "trigger" in r: r["name"] = "BackupDaily"; r["trigger"]["schedule"]["repeatingTimeIntervals"] = ["R/2026-01-01T09:00:00+00:00/P1D"]
    if "lifecycles" in r: r["lifecycles"][0]["deleteAfter"]["duration"] = "P14D"
json.dump(p, open(sys.argv[1], "w"))' "$tmp/policy.json"
    $DP backup-policy create -g "$BACKUPS" --vault-name $VAULT -n $POLICY --policy "@$tmp/policy.json" -o none
  fi
  if [ -z "$(instance_for "$disk")" ]; then
    # The vault may read this one disk, and write snapshots to the backup group. Nothing else.
    principal=$($DP backup-vault show -g "$BACKUPS" --vault-name $VAULT --query identity.principalId -o tsv)
    az role assignment create --assignee-object-id "$principal" --assignee-principal-type ServicePrincipal --role "Disk Backup Reader" --scope "$disk" -o none
    az role assignment create --assignee-object-id "$principal" --assignee-principal-type ServicePrincipal --role "Disk Snapshot Contributor" --scope "$(az group show -n "$BACKUPS" --query id -o tsv)" -o none
    $DP backup-instance initialize --datasource-type AzureDisk -l "$LOCATION" --datasource-id "$disk" --snapshot-resource-group-name "$BACKUPS" \
      --policy-id "$($DP backup-policy show -g "$BACKUPS" --vault-name $VAULT -n $POLICY --query id -o tsv)" -o json > "$tmp/instance.json"
    # New permissions take a few minutes to reach every part of Azure.
    for try in $(seq 12); do
      $DP backup-instance create -g "$BACKUPS" --vault-name $VAULT --backup-instance "@$tmp/instance.json" -o none 2>"$tmp/error" && break
      [ -n "$(instance_for "$disk")" ] && break # Azure accepted it but the answer got lost, e.g. this computer slept
      [ "$try" = 12 ] && { cat "$tmp/error"; exit 1; }
      sleep 20
    done
  fi
  rm -r "$tmp"
  local state=''
  for _ in $(seq 40); do
    state=$($DP backup-instance list -g "$BACKUPS" --vault-name $VAULT --query "[?properties.dataSourceInfo.resourceID=='$disk'].properties.protectionStatus.status | [0]" -o tsv)
    [ "$state" = ProtectionConfigured ] && break
    sleep 10
  done
  [ "$state" = ProtectionConfigured ] || { echo "Backups are not on yet (Azure says: $state). Run '$0 setup' again in a few minutes."; exit 1; }
  echo "Backups are on: daily at 09:00 UTC, kept for 14 days."
}

list() { az snapshot list -g "$BACKUPS" --query "sort_by([], &timeCreated)[].{snapshot:name, made:timeCreated, state:provisioningState}" -o table; }

now() {
  local before
  before=$(az snapshot list -g "$BACKUPS" --query 'length([])' -o tsv)
  $DP backup-instance adhoc-backup -g "$BACKUPS" --vault-name $VAULT --backup-instance-name "$(instance_for "$(data_disk)")" --rule-name BackupDaily -o none
  for _ in $(seq 50); do
    [ "$(az snapshot list -g "$BACKUPS" --query "length([?provisioningState=='Succeeded'])" -o tsv)" -gt "$before" ] && { list; return; }
    sleep 10
  done
  echo "Started, but not finished after 8 minutes. Check later with: $0 list"; exit 1
}

restore() {
  local snapshot old new
  snapshot=$(az snapshot show -g "$BACKUPS" -n "$1" --query id -o tsv)
  old=$(data_disk) new=baton-data-$(date -u +%Y%m%d%H%M%S)
  az disk create -g "$GROUP" -n "$new" -l "$LOCATION" --source "$snapshot" --sku StandardSSD_LRS -o none
  echo "Stopping the hub and switching disks..."
  case "$(on_server 'systemctl stop baton && umount /var/lib/baton && echo RELEASED')" in *RELEASED*) ;; *) echo "Couldn't release the current disk; nothing was changed."; on_server 'mountpoint -q /var/lib/baton || mount /var/lib/baton; systemctl start baton' >/dev/null; az disk delete -g "$GROUP" -n "$new" --yes -o none; exit 1;; esac
  az vm disk detach -g "$GROUP" --vm-name $VM -n "${old##*/}" -o none
  az vm disk attach -g "$GROUP" --vm-name $VM -n "$new" --lun 0 -o none
  # The copy has the same filesystem id, so it mounts in the same place.
  case "$(on_server 'udevadm settle; systemctl daemon-reload; mount /var/lib/baton; systemctl start baton; sleep 3; curl -fsS http://127.0.0.1:7777/health && mountpoint -q /var/lib/baton && echo RESTORED')" in *RESTORED*) ;; *) echo "The hub didn't start on the restored disk. The previous disk is ${old##*/}"; exit 1;; esac
  echo "Restored. The previous disk is kept as ${old##*/}; delete it once you're sure."
  setup # backups have to follow the new disk
  # Existing backups of the previous disk still expire on schedule; it just gets no new ones.
  local previous
  previous=$(instance_for "$old")
  [ -z "$previous" ] || $DP backup-instance suspend-backup -g "$BACKUPS" --vault-name $VAULT -n "$previous" -o none
}

case "${1:-}" in
  setup|now|list) "$1";;
  restore) [ -n "${2:-}" ] || { list; echo "Say which snapshot to restore."; exit 1; }; restore "$2";;
  *) sed -n '2,7p' "$0"; exit 1;;
esac
