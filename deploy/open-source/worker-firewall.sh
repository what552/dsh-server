#!/usr/bin/env bash
# Installs the managed chains in the current Linux network namespace only.
set -euo pipefail
bridge=${1:?bridge interface required}
gateway=${2:?bridge IPv4 required}
port=${3:?internal port required}
[[ ( $bridge == hsw+ || $bridge =~ ^[a-zA-Z0-9_.-]{1,15}$ ) && $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]]
if [[ $bridge == hsw+ && $gateway == dynamic ]]; then
  # Only the gateway of the bridge a worker arrived on: another account's bridge gateway stays closed.
  dest="-m addrtype --dst-type LOCAL --limit-iface-in"
else
  [[ $gateway =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]
  ip -4 -o addr show dev "$bridge" | awk -v ip="$gateway" '{split($4,a,"/");if(a[1]==ip)found=1}END{exit !found}'
  dest="-d $gateway"
fi
iptables -w -S DOCKER-USER >/dev/null
if [[ -d /proc/sys/net/ipv6 ]]; then
  command -v ip6tables >/dev/null
  for chain in INPUT FORWARD; do
    ip6tables -w -C "$chain" -i "$bridge" -j DROP 2>/dev/null || ip6tables -w -I "$chain" 1 -i "$bridge" -j DROP
  done
fi
# Replace our rules as one transaction. Never flush the host firewall or Docker-owned chains.
{
  echo '*filter'
  echo ':HARNESS-WKR-IN - [0:0]'
  echo ':HARNESS-WKR-FWD - [0:0]'
  echo ':HARNESS-WKR-DROP - [0:0]'
  echo '-F HARNESS-WKR-IN'
  echo '-F HARNESS-WKR-FWD'
  echo '-F HARNESS-WKR-DROP'
  # Rate-limited kernel log of refused worker traffic, so probing shows up in host monitoring.
  echo '-A HARNESS-WKR-DROP -m limit --limit 12/min --limit-burst 6 -j LOG --log-prefix "HARNESS-WKR-DROP " --log-level 4'
  echo '-A HARNESS-WKR-DROP -j DROP'
  echo '-A HARNESS-WKR-IN -m conntrack --ctdir REPLY --ctstate ESTABLISHED -j ACCEPT'
  echo '-A HARNESS-WKR-FWD -m conntrack --ctdir REPLY --ctstate ESTABLISHED -j RETURN'
  echo "-A HARNESS-WKR-IN $dest -p tcp --dport $port -j ACCEPT"
  echo '-A HARNESS-WKR-IN -j HARNESS-WKR-DROP'
  for blocked in 169.254.0.0/16 100.64.0.0/10; do
    echo "-A HARNESS-WKR-FWD -d $blocked -j HARNESS-WKR-DROP"
  done
  # Docker-published ports may already have been DNATed; also compare their original destination.
  while read -r addr; do
    echo "-A HARNESS-WKR-FWD -m conntrack --ctorigdst $addr -j HARNESS-WKR-DROP"
  done < <(ip -4 -o addr show | awk '{split($4,a,"/"); print a[1]}')
  if [[ $bridge == hsw+ ]]; then echo '-A HARNESS-WKR-FWD -o hsw+ -j HARNESS-WKR-DROP'; fi
  echo '-A HARNESS-WKR-FWD -j RETURN'
  for pair in INPUT:HARNESS-WKR-IN DOCKER-USER:HARNESS-WKR-FWD; do
    chain=${pair%:*}; target=${pair#*:}
    if iptables -w -C "$chain" -i "$bridge" -j "$target" 2>/dev/null; then
      echo "-D $chain -i $bridge -j $target"
    fi
    echo "-I $chain 1 -i $bridge -j $target"
  done
  echo COMMIT
} | iptables-restore -w --noflush

# Worker-originated requests to local services are already handled by INPUT;
# skip any new DNAT to a published container port on a host address.
iptables -w -t nat -C PREROUTING -i "$bridge" -m addrtype --dst-type LOCAL -j ACCEPT 2>/dev/null ||
  iptables -w -t nat -I PREROUTING 1 -i "$bridge" -m addrtype --dst-type LOCAL -j ACCEPT
