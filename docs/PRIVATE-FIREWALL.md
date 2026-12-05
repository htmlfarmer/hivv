# Private Firewall — the OS egress profile (P8 · A0.10 · A0.12)

> **The law of the three layers:** `egress-guard` (P2) is the **belt** — it
> monkey-patches http/https/fetch/net/dns and makes a misbehaving module
> *impossible*. `canAttempt` (P5) is the **braces** — well-behaved modules
> ask first and never try. **This document is the vault door** — the kernel
> is the only boundary that sees what a monkey-patch cannot: native addons,
> grandchild processes, and anything that opens a socket itself.
> `hivv company verify-privacy` reports whether the door is up.

Everything below is **deny-by-default outbound**: the gateway may talk to
loopback, company space, and hosts you explicitly allow — nothing else,
ever.

---

## Linux · systemd (recommended — applies to the service itself)

The gateway runs as `hivv-company.service` (installed by
`companies/install-hivv.sh`). A drop-in adds per-address allowlists that
**the kernel enforces** for that process:

```bash
sudo systemctl edit hivv-company.service
```

Paste:

```ini
[Service]
# deny everything outbound …
IPAddressDeny=any
# … except loopback and company space (add your ranges, delete what you don't use)
IPAddressAllow=localhost
IPAddressAllow=10.0.0.0/8
IPAddressAllow=172.16.0.0/12
IPAddressAllow=192.168.0.0/16
```

```bash
sudo systemctl daemon-reload && sudo systemctl restart hivv-company.service
systemctl show hivv-company.service -p IPAddressDeny --value   # → any
```

`verify-privacy` reads exactly that property — when it says `any`, the
OS backstop line reads **active**.

## Linux · nftables (works without systemd — containers, cron-started gateways)

A table dedicated to the gateway's owner (the user that runs `node`):

```bash
# /etc/nftables.d/hivv-egress.nft — then: sudo nft -f /etc/nftables.d/hivv-egress.nft
table inet hivv_egress {
  chain output {
    type filter hook output priority 0; policy accept;
    # our own table: owner match = only the gateway's traffic
    meta skuid "hivv" ip daddr { 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 } accept
    meta skuid "hivv" ip daddr { 169.254.0.0/16, 224.0.0.0/4, 255.255.255.255/32 } accept
    meta skuid "hivv" ct state new drop
    meta skuid "hivv" ct state established accept
  }
}
```

No `hivv` system user (local-mode runs as you)? Replace `meta skuid "hivv"`
with `meta skuid "<your-user>"`. **ufw** equivalent for a quick box:

```bash
sudo ufw default deny outgoing
sudo ufw allow out to any port 53 comment 'DNS — see A0.12 below'
sudo ufw allow out to 10.0.0.0/8
sudo ufw allow out to 172.16.0.0/12
sudo ufw allow out to 192.168.0.0/16
sudo ufw allow out from any to 127.0.0.0/8
sudo ufw reload
```

## A0.12 · DNS is a side door — close it too

A blocked TCP connect still leaks **queries**: any process can ask
`8.8.8.8` where it wanted to go. Close it at the same layer:

- **nftables** — resolver traffic only ever internal (add to the table above):
  ```
  meta skuid "hivv" udp dport 53 ip daddr { 10.0.0.0/8, 192.168.0.0/16, 127.0.0.0/8 } accept
  meta skuid "hivv" udp dport 53 drop
  meta skuid "hivv" tcp dport 53 ip daddr { 10.0.0.0/8, 192.168.0.0/16, 127.0.0.0/8 } accept
  meta skuid "hivv" tcp dport 53 drop
  ```
- **systemd** — pair the `IPAddressDeny=any` drop-in with a stub resolver
  on `127.0.0.1` (unbound/dnsmasq) so the gateway has NO path to a public
  resolver.
- **Windows** — an outbound rule blocking UDP/TCP 53 to anything but your
  internal resolver (below).

The application layer already fails closed on unresolvable names
(`egress-guard` refuses when DNS cannot prove company space) — this
closes the *observation* channel, not just the connect channel.

## macOS · pf

```bash
# /etc/pf.anchors/hivv-egress — load via /etc/pf.conf (see man pf.conf)
pass out quick on lo0 all
pass out quick from any to {127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16}
block out quick proto {tcp udp} from any to any
# then: sudo pfctl -f /etc/pf.conf && sudo pfctl -a hivv-egress -f /etc/pf.anchors/hivv-egress
```

macOS runs the gateway as your user — pf cannot match on uid, so these
rules are **box-wide**: run a company install on a box whose only outbound
need is the gateway.

## Windows Firewall

```powershell
# Deny outbound for node.exe except loopback + private ranges
New-NetFirewallRule -DisplayName "HIVV company - deny outbound" `
  -Direction Outbound -Program "$env:ProgramFiles\nodejs\node.exe" -Action Block
New-NetFirewallRule -DisplayName "HIVV company - allow loopback/private" `
  -Direction Outbound -Program "$env:ProgramFiles\nodejs\node.exe" `
  -RemoteAddress 127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16 -Action Allow
```

Order matters: the Allow rule must be evaluated for the program too
(verify with `Get-NetFirewallRule`). DNS: block `node.exe` to port 53
except your resolver.

## Docker · internal network

The strongest form — the container gets **no route out** at all:

```yaml
networks:
  company:
    internal: true      # no NAT, no egress by construction
services:
  hivv:
    networks: [company]
```

An `internal: true` network has no gateway: nothing can leave, even from a
native addon the monkey-patch cannot see. Publish only
`127.0.0.1:3011:3011`.

## Verify — do not trust the recipe, probe the running box

```bash
hivv company verify-privacy     # includes the "OS egress backstop" line
systemctl show hivv-company.service -p IPAddressDeny --value  # any = on
nft list ruleset | grep hivv_egress                           # table present
```

And the application-level truth (works with or without the OS layer):

```bash
curl -s localhost:3011/api/privacy/egress | python3 -m json.tool
```

**Layering is not redundancy you may skip:** P2 proves the app cannot be
talked into leaking; P5 proves well-behaved code never asks; this file
proves the *kernel* refuses — because a monkey-patch cannot see a native
addon or a grandchild process. Ship all three.
