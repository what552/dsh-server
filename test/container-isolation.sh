#!/usr/bin/env bash
# The three network namespaces have no host-facing interface; veth pairs join them directly.
set -euo pipefail
cd "$(dirname "$0")/.."
image=${FIREWALL_TEST_IMAGE:-harness-firewall-test:local}
docker build -q -t "$image" test/firewall >/dev/null
id="harn-fw-$$-$RANDOM"
router="$id-router"; worker="$id-worker"; peer="$id-peer"
cleanup() {
  docker rm -f "$worker" "$router" "$peer" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker run -d --network none --name "$router" --cap-add NET_ADMIN --sysctl net.ipv4.ip_forward=1 \
  -v "$PWD/deploy/open-source/worker-firewall.sh:/apply:ro" "$image" sleep infinity >/dev/null
docker run -d --network none --name "$peer" --cap-add NET_ADMIN "$image" sleep infinity >/dev/null
flags=()
while IFS= read -r flag; do flags+=("$flag"); done < <(node --input-type=module -e "
  import {build} from './test/bundle.mjs';const {containerSecurity}=await build('src/platform/container-limits.ts');
  console.log(containerSecurity({},1000,1000).join('\n'))")
docker run -d --network none --name "$worker" "${flags[@]}" "$image" sleep infinity >/dev/null
docker inspect --format '{{json .HostConfig}}' "$worker" | python3 -c '
import json,sys
c=json.load(sys.stdin)
assert c["CapDrop"]==["ALL"] and c["Memory"]==c["MemorySwap"]==2*1024**3
assert c["NanoCpus"]==1500000000 and c["PidsLimit"]==512
assert {"no-new-privileges=true","no-new-privileges"}.intersection(c["SecurityOpt"])'

[[ $(docker exec "$worker" id -u) == 1000 ]]
gw=192.0.2.1; dest=198.51.100.2; inif=account0
setup_link() {
  local client=$1 router_if=$2 client_addr=$3 router_addr=$4
  docker run --rm --network "container:$client" --pid "container:$router" --cap-add NET_ADMIN "$image" \
    ip link add dev net0 type veth peer name "$router_if" netns 1
  docker run --rm --network "container:$client" --cap-add NET_ADMIN "$image" sh -ec \
    'ip addr add "$1/30" dev net0; ip link set net0 up; ip route add default via "$2"' sh "$client_addr" "$router_addr"
  docker exec "$router" ip addr add "$router_addr/30" dev "$router_if"
  docker exec "$router" ip link set "$router_if" up
}
setup_link "$worker" "$inif" 192.0.2.2 "$gw"
setup_link "$peer" uplink0 "$dest" 198.51.100.1
targets=(169.254.169.254 100.100.100.200 100.64.1.2 203.0.113.80)
for ip in "${targets[@]}"; do
  docker exec "$peer" ip address add "$ip/32" dev lo
  docker exec "$router" ip route add "$ip/32" via "$dest"
done
docker exec "$router" iptables -N DOCKER-USER
docker exec "$router" iptables -I FORWARD -j DOCKER-USER
serve(){
  docker exec -d "$1" python3 -c '
import socket,sys
with socket.socket() as server:
    server.bind(("0.0.0.0", int(sys.argv[1])))
    server.listen()
    while True:
        client,_=server.accept()
        with client:
            client.recv(4096)
            client.sendall(b"HTTP/1.0 204 No Content\r\nConnection: close\r\n\r\n")
' "$2"
}
serve "$router" 22
serve "$router" 4320
serve "$peer" 8000
probe(){ docker exec "$worker" curl --noproxy '*' --connect-timeout 1 --max-time 2 -fsS -o /dev/null "http://$1/"; }
for target in "$gw:22" "$gw:4320" "${targets[@]/%/:8000}"; do
  for attempt in 1 2 3 4 5; do probe "$target" && break; sleep .2; done
  probe "$target" || {
    echo "fixture unavailable before filtering" >&2
    docker exec "$peer" ss -tln
    docker exec "$peer" ip route
    docker exec "$router" ip route
    docker exec "$worker" ip route
    docker exec "$router" iptables -nvL FORWARD
    docker exec "$router" iptables -t nat -nvL POSTROUTING
    docker exec "$router" curl --noproxy '*' --max-time 2 -fsS -o /dev/null "http://$dest:8000/"
    exit 1
  }
done
for pass in 1 2; do docker exec "$router" /apply "$inif" "$gw" 4320; done
probe "$gw:4320"
probe "203.0.113.80:8000"
for target in "$gw:22" 169.254.169.254:8000 100.100.100.200:8000 100.64.1.2:8000; do
  if probe "$target" 2>/dev/null; then echo "unexpected connectivity to test listener $target" >&2; exit 1; fi
done
echo 'Worker limits, internal callback, host input and forwarded address filters passed (isolated fixtures).'

# The Docker Engine runs these account networks in Linux, including under Docker Desktop.
a=$(node -p "require('node:crypto').randomUUID()")
b=$(node -p "require('node:crypto').randomUUID()")
a_container="$id-account-a"; b_container="$id-account-b"
clean_accounts() {
  docker rm -f "$a_container" "$b_container" >/dev/null 2>&1 || true
  node --input-type=module - "$a" "$b" <<'JS'
import {build} from './test/bundle.mjs';
const {removeWorkerNetwork}=await build('src/platform/worker-network.ts');
await Promise.all(process.argv.slice(2).map(removeWorkerNetwork));
JS
}
trap 'clean_accounts; cleanup' EXIT
node --input-type=module - "$a" "$b" <<'JS'
import {build} from './test/bundle.mjs';
const {ensureWorkerNetwork}=await build('src/platform/worker-network.ts');
for (const id of process.argv.slice(2)) await ensureWorkerNetwork(id);
JS
docker run -d --network "harness-net-$a" --name "$a_container" "${flags[@]}" "$image" sleep infinity >/dev/null
docker run -d --network "harness-net-$b" --name "$b_container" "${flags[@]}" "$image" sleep infinity >/dev/null
for pair in "$a:$a_container" "$b:$b_container"; do
  account=${pair%%:*}; container=${pair#*:}
  networks=$(docker inspect --format '{{range $name, $value := .NetworkSettings.Networks}}{{$name}}{{" "}}{{end}}' "$container")
  [[ $networks == "harness-net-$account " ]]
  serve "$container" 3081
  ready=false
  for attempt in 1 2 3 4 5; do
    if docker exec "$container" curl --noproxy '*' -fsS -o /dev/null http://127.0.0.1:3081/; then ready=true; break; fi
    sleep .2
  done
  [[ $ready == true ]]
done
account_addr(){ docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
for pair in "$a_container:$b_container" "$b_container:$a_container"; do
  from=${pair%%:*}; to=${pair#*:}; address=$(account_addr "$to")
  if docker exec "$from" curl --noproxy '*' --connect-timeout 1 --max-time 2 -fsS "http://$address:3081/" >/dev/null 2>&1; then
    echo 'Account isolation failed: cross-account TCP 3081 was reachable.' >&2
    exit 1
  fi
done
echo 'Each account has one isolated Linux bridge; cross-account TCP 3081 failed in both directions.'
