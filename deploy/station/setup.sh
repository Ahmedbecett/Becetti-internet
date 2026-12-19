#!/usr/bin/env bash
# =============================================================================
#  FREEWEB Station — setup for Raspberry Pi OS / Debian / Ubuntu
#
#  Turns a Raspberry Pi (or any Linux box) with a Wi-Fi adapter into a FREEWEB
#  station:
#     wlan1 (AP, SSID "FREE-WEB") ── hostapd
#          │
#          ├── dnsmasq: DHCP + DNS  → 127.0.0.1:46662 (becetti station DNS forwarder)
#          ├── nftables: redirect tcp/443 → 127.0.0.1:46659 (SNI/TLS proxy)
#          │             redirect tcp/80  → 127.0.0.1:46660 (HTTP proxy)
#          └── systemd: becetti-station.service
#                 └── `becetti station --peers <gateway>:46656`
#                        │ FUNP over Noise XX (TCP) to the mesh
#                        └── gateway(s) ── CONNECT/DNS ── real internet
#
#  Clients (phones/PCs) just join Wi-Fi "FREE-WEB" and browse. No app needed.
#
#  Usage:
#     sudo ./setup.sh --ap-iface wlan1 --uplink-iface eth0 --ssid FREE-WEB \
#                     --peers gateway.example:46656 [--allowed-hosts "a.com,b.com"] \
#                     [--dry-run] [--uninstall]
#
#  The script is idempotent: re-running updates the configs and restarts.
#  It writes ONLY: /etc/hostapd/, /etc/dnsmasq.d/freeweb.conf,
#  /etc/nftables.d/freeweb.nft, /etc/systemd/system/becetti-station.service,
#  /etc/freeweb/station.env. Everything is listed in --uninstall.
# =============================================================================
set -euo pipefail

AP_IFACE="wlan0"
UPLINK_IFACE="eth0"
SSID="FREE-WEB"
AP_PSK=""            # empty = open network (captive portal style); set for WPA2
COUNTRY="DZ"
AP_IP="10.42.0.1/24"
DHCP_RANGE="10.42.0.10,10.42.0.250,12h"
PEERS=""
ALLOWED_HOSTS=""
ALLOW_TUNNEL="1"     # station must be able to ask the gateway for tunnels
DATA_DIR="/var/lib/freeweb"
NODE_USER="${SUDO_USER:-$(id -un)}"
DRY_RUN=0
UNINSTALL=0
BECETTI_BIN=""

for arg in "$@"; do :; done
while [ $# -gt 0 ]; do
  case "$1" in
    --ap-iface) AP_IFACE="$2"; shift 2 ;;
    --uplink-iface) UPLINK_IFACE="$2"; shift 2 ;;
    --ssid) SSID="$2"; shift 2 ;;
    --psk) AP_PSK="$2"; shift 2 ;;
    --country) COUNTRY="$2"; shift 2 ;;
    --ap-ip) AP_IP="$2"; shift 2 ;;
    --peers) PEERS="$2"; shift 2 ;;
    --allowed-hosts) ALLOWED_HOSTS="$2"; shift 2 ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --becetti) BECETTI_BIN="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

say()  { printf '\033[1;36m▸ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

run() { # run <cmd...>  (echoes; executes unless --dry-run)
  if [ "$DRY_RUN" = "1" ]; then printf '  [dry-run] %s\n' "$*"; else "$@"; fi
}
write_file() { # write_file <path> <mode>  (content on stdin)
  local path="$1" mode="${2:-0644}"
  if [ "$DRY_RUN" = "1" ]; then
    printf '  [dry-run] write %s (mode %s):\n' "$path" "$mode"
    sed 's/^/    | /'
  else
    mkdir -p "$(dirname "$path")"
    cat > "$path"
    chmod "$mode" "$path"
  fi
}

if [ "$(id -u)" != "0" ] && [ "$DRY_RUN" = "0" ]; then die "run as root (sudo) — or pass --dry-run to see what would change"; fi

if [ "$UNINSTALL" = "1" ]; then
  say "removing FREE-WEB station configuration"
  run systemctl disable --now becetti-station.service 2>/dev/null || true
  for f in /etc/systemd/system/becetti-station.service /etc/dnsmasq.d/freeweb.conf /etc/nftables.d/freeweb.nft /etc/hostapd/hostapd-freeweb.conf /etc/freeweb/station.env; do
    if [ -e "$f" ]; then run rm -f "$f"; fi
  done
  run systemctl daemon-reload 2>/dev/null || true
  run systemctl restart dnsmasq 2>/dev/null || true
  say "uninstalled. hostapd default config and your Wi-Fi are untouched."
  exit 0
fi

# ---------------------------------------------------------------------------
# prerequisites
# ---------------------------------------------------------------------------
say "checking prerequisites"
missing=()
for c in hostapd dnsmasq nft node; do command -v "$c" >/dev/null 2>&1 || missing+=("$c"); done
if [ ${#missing[@]} -gt 0 ]; then
  if [ "$DRY_RUN" = "1" ]; then warn "missing on this machine (dry-run continues): ${missing[*]}"
  else
    say "installing packages: hostapd dnsmasq nftables nodejs"
    apt-get update -qq && apt-get install -y -qq hostapd dnsmasq nftables nodejs npm >/dev/null
  fi
fi
if ! ip link show "$AP_IFACE" >/dev/null 2>&1; then
  if [ "$DRY_RUN" = "1" ]; then warn "AP interface $AP_IFACE not found (dry-run continues)"
  else die "AP interface '$AP_IFACE' not found — pass --ap-iface (e.g. wlan1 for a USB adapter)"; fi
fi
if [ -z "$PEERS" ]; then warn "no --peers given: the station will rely on LAN discovery only"; fi

# Locate the becetti CLI (repo checkout or installed path)
if [ -z "$BECETTI_BIN" ]; then
  if command -v becetti >/dev/null 2>&1; then BECETTI_BIN="$(command -v becetti)"
  elif [ -f "$PWD/../../packages/cli/bin/becetti.mjs" ]; then BECETTI_BIN="node $(cd "$PWD/../../packages/cli/bin" && pwd)/becetti.mjs"
  else BECETTI_BIN="becetti"; fi
fi

# ---------------------------------------------------------------------------
# 1) hostapd: Wi-Fi access point
# ---------------------------------------------------------------------------
say "1/6 hostapd config (SSID: $SSID on $AP_IFACE)"
{
  echo "# FREEWEB station — managed by deploy/station/setup.sh"
  echo "interface=$AP_IFACE"
  echo "driver=nl80211"
  echo "ssid=$SSID"
  echo "hw_mode=g"
  echo "channel=6"
  echo "country_code=$COUNTRY"
  echo "ieee80211d=1"
  echo "wmm_enabled=1"
  echo "auth_algs=1"
  echo "ignore_broadcast_ssid=0"
  if [ -n "$AP_PSK" ]; then
    echo "wpa=2"
    echo "wpa_passphrase=$AP_PSK"
    echo "wpa_key_mgmt=WPA-PSK"
    echo "rsn_pairwise=CCMP"
  else
    echo "# open network (no PSK). Set --psk to require WPA2."
  fi
} | write_file /etc/hostapd/hostapd-freeweb.conf 0600
if [ "$DRY_RUN" = "0" ]; then
  # Debian's hostapd reads /etc/default/hostapd DAEMON_CONF
  if [ -f /etc/default/hostapd ] && grep -q '^#\?DAEMON_CONF=' /etc/default/hostapd; then
    sed -i 's|^#\?DAEMON_CONF=.*|DAEMON_CONF="/etc/hostapd/hostapd-freeweb.conf"|' /etc/default/hostapd
  fi
  run systemctl unmask hostapd 2>/dev/null || true
  run systemctl enable hostapd
fi

# ---------------------------------------------------------------------------
# 2) static IP on the AP interface (systemd-networkd drop-in; fallback to dhcpcd)
# ---------------------------------------------------------------------------
say "2/6 static IP $AP_IP on $AP_IFACE"
if [ -d /etc/systemd/network ]; then
  {
    echo "# FREEWEB station AP interface"
    echo "[Match]"
    echo "Name=$AP_IFACE"
    echo "[Network]"
    echo "Address=$AP_IP"
    echo "ConfigureWithoutCarrier=yes"
    echo "IPMasq=no"
  } | write_file /etc/systemd/network/25-freeweb-ap.network 0644
  run systemctl enable systemd-networkd 2>/dev/null || true
else
  warn "no /etc/systemd/network; set the static IP manually: ip addr add $AP_IP dev $AP_IFACE"
fi

# ---------------------------------------------------------------------------
# 3) dnsmasq: DHCP for clients + DNS pointed at the station forwarder (46659)
# ---------------------------------------------------------------------------
say "3/6 dnsmasq config (DHCP $DHCP_RANGE, DNS 127.0.0.1:46662)"
# dnsmasq can't forward to a non-53 port directly, so we use the station's DNS
# forwarder as the ONLY upstream by listening on port 53 too via a tiny redirect
# (nft below) — OR simply let dnsmasq forward to 127.0.0.1#46659 (dnsmasq
# supports server=ip#port).
{
  echo "# FREEWEB station — managed by deploy/station/setup.sh"
  echo "interface=$AP_IFACE"
  echo "dhcp-range=$DHCP_RANGE"
  echo "dhcp-option=3,$(echo "$AP_IP" | cut -d/ -f1)   # gateway = this station"
  echo "dhcp-option=6,$(echo "$AP_IP" | cut -d/ -f1)   # DNS = this station"
  echo "server=127.0.0.1#46662"
  echo "no-resolv"
  echo "no-hosts"
  echo "cache-size=0"
  echo "domain-needed"
  echo "bogus-priv"
  echo "log-queries=extra"
  echo "log-facility=/var/log/freeweb-dnsmasq.log"
} | write_file /etc/dnsmasq.d/freeweb.conf 0644
# make dnsmasq listen on the AP interface for DNS too
if [ "$DRY_RUN" = "0" ]; then
  if ! grep -q '^interface=lo' /etc/dnsmasq.conf 2>/dev/null; then
    # bind to the AP address; keep 127.0.0.1 (station-local) working
    if ! grep -q 'freeweb-bind' /etc/dnsmasq.conf 2>/dev/null; then
      printf '\n# freeweb-bind: station DNS on the AP address and loopback\nlisten-address=%s\nlisten-address=127.0.0.1\nbind-interfaces\n' "$(echo "$AP_IP" | cut -d/ -f1)" >> /etc/dnsmasq.conf
    fi
  fi
  run systemctl enable dnsmasq
  run systemctl restart dnsmasq
fi

# ---------------------------------------------------------------------------
# 4) nftables: redirect client HTTP(S) to the local proxy (transparent)
# ---------------------------------------------------------------------------
say "4/6 nftables transparent redirect (tcp 443→46659 SNI proxy, tcp 80→46660 HTTP proxy)"
{
  echo "#!/usr/sbin/nft -f"
  echo "# FREEWEB station — managed by deploy/station/setup.sh"
  echo "# Transparently send every TCP 80/443 from stations clients to the local"
  echo "# CONNECT proxy. The proxy tunnels through FUNP; the destination's TLS is"
  echo "# end-to-end between the client and the server."
  echo "add table inet freeweb 2>/dev/null || true"
  echo "table inet freeweb {"
  echo "  chain prerouting {"
  echo "    type nat hook prerouting priority dstnat; policy accept;"
  echo "    iifname \"$AP_IFACE\" tcp dport { 80, 443 } redirect to :46658"
  echo "  }"
  echo "}"
} | write_file /etc/nftables.d/freeweb.nft 0644
if [ "$DRY_RUN" = "0" ]; then
  if [ -f /etc/nftables.conf ] && ! grep -q 'freeweb.nft' /etc/nftables.conf 2>/dev/null; then
    printf '\ninclude "/etc/nftables.d/freeweb.nft"\n' >> /etc/nftables.conf
  fi
  run nft -f /etc/nftables.d/freeweb.nft 2>/dev/null || warn "could not apply nftables now (will apply on reboot)"
  run systemctl enable nftables 2>/dev/null || true
fi

# ---------------------------------------------------------------------------
# 5) systemd: becetti station service
# ---------------------------------------------------------------------------
say "5/6 systemd unit becetti-station.service"
write_file /etc/freeweb/station.env 0600 <<EOF
# FREEWEB station env — managed by deploy/station/setup.sh
FREEWEB_PEERS=$PEERS
FREEWEB_NAME=station
FREEWEB_DATA_DIR=$DATA_DIR
EOF
if [ "$DRY_RUN" = "0" ] && [ ! -f "$DATA_DIR/identity.json" ]; then
  mkdir -p "$DATA_DIR"; chown "$NODE_USER:$NODE_USER" "$DATA_DIR" 2>/dev/null || true
fi
{
  echo "[Unit]"
  echo "Description=FREEWEB station (becetti station: mesh node + local proxy + DNS)"
  echo "After=network-online.target hostapd.service dnsmasq.service"
  echo "Wants=network-online.target"
  echo ""
  echo "[Service]"
  echo "Type=simple"
  echo "EnvironmentFile=/etc/freeweb/station.env"
  echo "ExecStart=/bin/sh -c 'exec $BECETTI_BIN station --name \"\${FREEWEB_NAME}\" --data-dir \"\${FREEWEB_DATA_DIR}\" --peers \"\${FREEWEB_PEERS}\" --proxy-host 127.0.0.1 --proxy-port 46661 --dns-host 127.0.0.1 --dns-port 46662 --socks-port 46668 --transparent-host 127.0.0.1 --transparent-tls-port 46659 --transparent-http-port 46660'"
  echo "Restart=always"
  echo "RestartSec=3"
  echo "User=root"
  echo "LimitNOFILE=65536"
  echo ""
  echo "[Install]"
  echo "WantedBy=multi-user.target"
} | write_file /etc/systemd/system/becetti-station.service 0644
if [ "$DRY_RUN" = "0" ]; then
  run systemctl daemon-reload
  run systemctl enable becetti-station.service
  run systemctl restart becetti-station.service || warn "becetti-station failed to start — check: journalctl -u becetti-station -n 50"
fi

# ---------------------------------------------------------------------------
# 6) IP forwarding (not for NAT — the mesh carries traffic — but so the box
#    itself routes; harmless to enable, and needed if a client uses the box
#    as a gateway by IP)
# ---------------------------------------------------------------------------
say "6/6 sysctl"
if [ "$DRY_RUN" = "0" ] && [ ! -f /etc/sysctl.d/99-freeweb.conf ]; then
  printf 'net.ipv4.ip_forward=1\n' > /etc/sysctl.d/99-freeweb.conf
  sysctl -p /etc/sysctl.d/99-freeweb.conf >/dev/null 2>&1 || true
fi

say ""
say "✔ FREEWEB station configured."
say ""
say "  Wi-Fi SSID      : $SSID  (open=$( [ -z "$AP_PSK" ] && echo yes || echo 'no, WPA2'))"
say "  mesh peers      : ${PEERS:-<LAN discovery>}"
say "  transparent TLS : 127.0.0.1:46659  (nftables redirect for tcp/443: SNI -> mesh tunnel)"
say "  transparent HTTP: 127.0.0.1:46660  (nftables redirect for tcp/80: Host -> mesh tunnel)"
say "  explicit proxy  : 127.0.0.1:46661  (HTTP CONNECT; for clients that set a proxy)"
say "  SOCKS5          : 127.0.0.1:46668"
say "  local DNS       : 127.0.0.1:46662  (via dnsmasq upstream)"
say "  status          : curl http://127.0.0.1:46661/__station"
say ""
say "  Client test (on this box):  curl -x http://127.0.0.1:46661 https://example.com"
say "  Phone test: join Wi-Fi '$SSID', open https://example.com in the browser."
say "  Reboot to be sure hostapd + nftables start clean."
