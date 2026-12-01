#!/usr/bin/env bash
# Run from the shared project checkout on the Mac.
set -euo pipefail
for tool in limactl mkcert caddy; do
  command -v "$tool" >/dev/null || { echo "Missing $tool (install with brew install $tool)" >&2; exit 1; }
done
ip=${LAN_IP:-$(ipconfig getifaddr "$(route -n get default | awk '/interface:/{print $2}')")}
[[ $ip =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Set LAN_IP to the Mac Wi-Fi IPv4 address' >&2; exit 1; }
instance=${LIMA_INSTANCE:-$(awk '$1=="vm:"{vm=1;next} vm && $1=="name:"{print $2;exit}' .clauded.yaml)}
app_port=${LAN_APP_PORT:-3000}
entry=${LAN_ENTRY_PATH:-/}
[[ $app_port =~ ^[0-9]+$ && $entry == /* ]] || { echo 'Expected a numeric app port and absolute entry path' >&2; exit 1; }
# Keep both candidate sockets allocated until their ports have been selected.
read -r app_forward gateway_port <<< "$(python3 - <<'PYPORT'
import socket
sockets = [socket.socket() for _ in range(2)]
for sock in sockets:
    sock.bind(("", 0))
print(*(sock.getsockname()[1] for sock in sockets))
PYPORT
)"
name=${LAN_HOSTNAME:-}
if [[ -n $name && ! $name =~ ^[a-zA-Z0-9-]+\.local$ ]]; then
  echo 'LAN_HOSTNAME must be a single label ending in .local' >&2
  exit 1
fi
forward=(-L "127.0.0.1:$app_forward:127.0.0.1:$app_port")
config=$(limactl ls --format='{{.SSHConfigFile}}' "$instance")
tmp=$(mktemp -d)
tunnel=
gateway=
advertiser=
cleanup() {
  if [[ -n $advertiser ]]; then kill "$advertiser" 2>/dev/null || true; fi
  if [[ -n $gateway ]]; then kill "$gateway" 2>/dev/null || true; fi
  if [[ -f "$tmp/session" ]] && cmp -s "$tmp/session" .lan-session; then rm -f .lan-session; fi
  if [[ -n $tunnel ]]; then kill "$tunnel" 2>/dev/null || true; fi
  rm -f "$tmp/session" "$tmp/cert.pem" "$tmp/key.pem" "$tmp/Caddyfile"
  rmdir "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
names=("$ip")
if [[ -n $name ]]; then names+=("$name"); fi
mkcert -cert-file "$tmp/cert.pem" -key-file "$tmp/key.pem" "${names[@]}"
ssh -T -F "$config" -S none -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 \
  -N "${forward[@]}" "lima-$instance" &
tunnel=$!
relay_route=
if [[ -n ${LAN_RELAY_UPSTREAM:-} ]]; then
  [[ $LAN_RELAY_UPSTREAM =~ ^[a-zA-Z0-9.-]+:[0-9]+$ ]] || { echo 'Invalid relay host:port' >&2; exit 1; }
  relay_route="@nostr_relay path /nostr-relay /nostr-relay/
  handle @nostr_relay {
    rewrite * /
    reverse_proxy $LAN_RELAY_UPSTREAM
  }"
fi
cat > "$tmp/Caddyfile" <<CONFIG
{
  admin off
  auto_https off
}
https://$ip:$gateway_port${name:+, https://$name:$gateway_port} {
  bind $ip
  tls "$tmp/cert.pem" "$tmp/key.pem"
  $relay_route
  handle {
    reverse_proxy 127.0.0.1:$app_forward {
      header_up Host localhost:$app_port
      header_up Origin http://localhost:$app_port
    }
  }
}
CONFIG
for ((i=0;i<40;i++)); do
  kill -0 "$tunnel" || exit 1
  if curl -fs --max-time 2 "http://127.0.0.1:$app_forward$entry" -o /dev/null; then break; fi
  sleep .25
done
if ((i==40)); then echo 'VM app unavailable' >&2; exit 1; fi
origin="https://$ip:$gateway_port"
caddy run --config "$tmp/Caddyfile" --adapter caddyfile &
gateway=$!
for ((i=0;i<60;i++)); do
  kill -0 "$gateway" || exit 1
  if curl --noproxy '*' --cacert "$(mkcert -CAROOT)/rootCA.pem" --max-time 2 -fs "$origin$entry" -o /dev/null; then break; fi
  sleep .25
done
if ((i==60)); then echo 'LAN HTTPS gateway unavailable' >&2; exit 1; fi
if [[ -n $name ]]; then
  dns-sd -P "${name%.local}" _https._tcp local "$gateway_port" "$name" "$ip" &
  advertiser=$!
  for ((i=0;i<12;i++)); do
    if curl --noproxy '*' --cacert "$(mkcert -CAROOT)/rootCA.pem" --max-time 1 -fs "https://$name:$gateway_port$entry" -o /dev/null; then
      origin="https://$name:$gateway_port"
      break
    fi
    sleep .25
  done
  if [[ $origin != "https://$name:$gateway_port" ]]; then
    echo "Named gateway https://$name:$gateway_port did not resolve on the Mac" >&2
    exit 1
  fi
fi
pin=$(openssl x509 -in "$tmp/cert.pem" -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A)
printf '%s\n%s\n%s\n' "$origin" "$pin" "$ip" > "$tmp/session"
session_tmp=$(mktemp .lan-session.XXXXXXXX)
cp "$tmp/session" "$session_tmp"
mv -f "$session_tmp" .lan-session
echo "Join from the same LAN: $origin$entry"
echo "IP address: https://$ip:$gateway_port$entry"
echo "Device trust certificate: $(mkcert -CAROOT)/rootCA.pem"
wait "$gateway"
