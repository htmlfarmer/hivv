# Installing HIVV

> HIVV is pronounced **HIVE** (like a beehive).

> **A company whose data must not leave? Use the private installer — nothing
> ever contacts hivv.org:**
>
> `curl -fsSL https://hivv.org/companies/install-hivv.sh | bash`
>
> Agent guide: <https://hivv.org/companies/AGENTS.md> · it never joins the
> hive, never sends telemetry, and fails closed to cloud AI. The public
> one-liner below is the OPPOSITE goal (it heartbeats to hivv.org).

There are three ways in, depending on what you want.

| Goal | Command |
|---|---|
| **Run your own AI gateway** (offline-capable) | `git clone` → `./setup.sh` |
| **Join the hive** (share your compute) | `curl -sSL https://hivv.org/install-hivv.sh \| bash` |
| **Use the hosted hive** (no install) | `https://hivv.org/v1` |

---

## 0. It asks you, and it installs what it can

The setup script **asks** three questions and acts on your answers — it never
silently decides for you:

| Question | Options | Default |
|---|---|---|
| **Where should HIVV be installed?** | 1) Just for me (`~/.local/share/hivv`, no password) · 2) System-wide (`/usr/local`, all users, asks for your sudo password) | Just for me |
| **Install a local AI model?** | 1) llama.cpp + a recommended open model · 2) Ollama · 3) Skip (add a cloud key later) | Skip |
| **Join the global hive?** | Your computer becomes a bee — it registers with hivv.org and can serve AI requests. Opt out any time with `hivv volunteer off`. | Yes |

The scripts **install missing dependencies for you** instead of stopping at
an error:

| Missing | What happens |
|---|---|
| Node.js 18+ | Installed via your package manager → NodeSource → fnm/nvm → official tarball (no sudo needed) |
| npm | Ships with Node.js — reinstalled together with it |
| Python 3.8+ | Installed via your package manager (optional — only the `hivv` CLI needs it) |
| PostgreSQL | **Optional.** Only needed for hosted mode; local-first needs no database at all |

If something genuinely cannot be installed automatically, the script prints
the **exact command to type** for your operating system — you are never left
guessing.

Supported package managers: `apt`, `dnf`, `yum`, `pacman`, `apk`, `zypper`,
`brew`, `winget`, `scoop`, `choco`.

### The gateway is not the same thing as a hive node

This trips people up, so it is worth being precise:

- The **gateway** (`setup.sh`) is your own local AI API server. It runs on
  `127.0.0.1:3011` and talks to your own models. That is the gateway.
- A **hive node** (bee) is your computer *registered with hivv.org*, visible
  to everyone in the network and able to serve requests to peers.

Registering as a node is done by the **CLI agent** (`hivv start`), not by the
gateway. `HIVV_HIVE_JOIN=1` only lets the gateway *check* the hub's health —
it never registers anything. So when setup asks "Join the global hive?" and
you say yes, it runs the agent for you and the machine appears in
`hivv nodes`.

---

## 1. Run your own gateway (local-first)

```bash
git clone https://github.com/htmlfarmer/hivv.git
cd hivv
./setup.sh
```

Windows:

```powershell
git clone https://github.com/htmlfarmer/hivv.git
cd hivv
.\scripts\setup-local.ps1
```

What you get:

- a complete gateway on `http://127.0.0.1:3011`
- **no PostgreSQL** — the database is optional
- **no internet** — local models are discovered automatically
- **no secrets to configure** — the session key is generated locally
- **no cloud** — nothing phones home unless you ask it to

Local models are auto-detected on ports `8080`, `8081`, `8082`, `8090`,
`11434` (ollama), `1234` (LM Studio), `5000`, and `8000`.

### Options

`./setup.sh` flags:

| Flag | What it does |
|---|---|
| `--check` | Validate everything, change nothing |
| `--db` | Hosted mode — adds PostgreSQL + PM2 + an admin user |
| `--port 3011` | Use a different port |
| `--no-auto` | Don't auto-install missing dependencies (`setup-local.sh` only) |

`./scripts/setup-local.sh` flags:

| Flag | What it does |
|---|---|
| `--check` | Validate everything, change nothing |
| `--join-hive` | Also register with the public hive (opt-in) |
| `--port 3011` | Use a different port |
| `--data-dir DIR` | Put state somewhere else |
| `--no-start` | Install, don't start |
| `--no-auto` | Don't auto-install missing dependencies |

Windows (`setup-local.ps1`): `-Check`, `-JoinHive`, `-Port`, `-DataDir`,
`-NoStart`, `-NoAuto`.

### After it starts

```bash
curl -s localhost:3011/api/health
curl -s localhost:3011/api/partner/manifest | jq .data
curl -s localhost:3011/v1/models
```

### Adding a cloud provider key (optional)

Local mode needs no key. If you want cloud fallback, write a JSON file:

```bash
mkdir -p ~/.local/share/hivv/keys
cat > ~/.local/share/hivv/keys/openai.json <<'EOF'
{
  "api_key": "sk-...",
  "api_endpoint": "https://api.openai.com/v1",
  "model": "gpt-4o-mini"
}
EOF
```

The file is written and read with mode `0600`. It is **never** sent anywhere
except the provider you named.

### Stopping it

```bash
kill $(cat ~/.local/share/hivv/hivv.pid)
# or
hivv local stop
```

### Hosted mode (with PostgreSQL)

```bash
./setup.sh --db
```

Adds PostgreSQL, runs the migrations, installs PM2, starts the gateway under
`pm2`, and creates an admin user. In non-interactive runs it generates the
admin password for you and prints it.

---

## 2. Join the hive (node agent)

### Linux · macOS · WSL

```bash
curl -sSL https://hivv.org/install-hivv.sh | bash
```

### Windows (PowerShell)

```powershell
iwr -useb https://hivv.org/install-hivv.ps1 | iex
```

Peek first (changes nothing):

```bash
curl -sSL https://hivv.org/install-hivv.sh | bash -s -- --experiment
```

User-local only (no sudo, nothing outside `$HOME`):

```bash
curl -sSL https://hivv.org/install-hivv.sh | bash -s -- --prefix=$HOME/.local
```

### Then

```bash
hivv start            # go live — your computer joins the hive
hivv up               # 3-line status
hivv chat "hello"     # talk to the distributed AI
hivv bees             # see the other bees
```

Uninstall: `--uninstall` (Windows: `-Uninstall`). Config is kept.

---

## 2b. The local AI on your GPU(s)

HIVV runs a real model on your own machine through
[llama.cpp](https://github.com/ggml-org/llama.cpp) — open weights, open
source, no big-tech. This section is the one that matters on a box with a
graphics card, because the difference between "GPU" and "CPU" here is
**3–4× the speed**, and the difference used to be invisible.

### See what you have — and make it work

```
hivv llm gpu
```

That is the ONE command. It shows the cards, makes sure the llama.cpp on
the box can actually use them (a CPU-only build is rebuilt with a GPU
backend), downloads a model that fits each card, serves one per card with
each pinned to its own card, and leaves the boot units enabled.

`hivv llm gpu --report` looks without touching anything.
`hivv llm cpu` is the mirror — it forces the CPU path.
`hivv llm setup --multi` is the explicit spelling of the same thing.

```

```
  GPU 0  AMD Radeon RX 550 / 550 Series (RADV POLARIS12)
        4096 MiB VRAM (4.0 GB)  ·  vulkan backend
        pci 0000:01:00.0  ·  backend index 0 (verified)
        fits: gemma-4:e2b (3.11 GB), qwen3:4b (2.5 GB), gemma4:e2b (2.49 GB)

  GPU 1  AMD Radeon R7 200 Series (RADV OLAND)
        2048 MiB VRAM (2.0 GB)  ·  vulkan backend
        pci 0000:05:00.0  ·  backend index 1 (verified)
        fits: gemma-1b (0.81 GB), qwen3:1.7b (1.11 GB), qwen3:0.6b (0.4 GB)

  total VRAM: 6144 MiB across 2 GPU(s)

  one model per card (the plan that uses both):
    GPU 0  gemma-4:e2b (3.11 GB)  →  :8080
    GPU 1  qwen3:1.7b (1.11 GB)  →  :8081
```

### The CPU path, when you want it

Some boxes need the CPU on purpose — a GPU busy with something else, a
driver that misbehaves, a shared machine whose card belongs to somebody
else. The switch is one word:

```
hivv llm cpu     # force the CPU: ngl=0, and the servers restart now
hivv llm gpu     # back to the GPU (and it clears the forced CPU setting)
```

The two are genuine opposites: `llm cpu` writes `-ngl 0` into the unit
(a server started *without* `-ngl` offloads anyway — measured: 1800 MiB on
one card and 1655 MiB on the other), and `llm gpu` clears it. Each owns
its own systemd units, so the CPU server and the per-card GPU servers
never fight for the same port.

It names every card, how much VRAM each one has, and which models actually
**fit** on it (weights + room for the KV cache and the compute buffer — the
same rule the VRAM gate uses before it lets a server start).

### Check the build can see a GPU

This is the one command worth running. A llama.cpp built without a GPU
backend is a **CPU-only binary**: it loads the model happily, it answers
happily, and it answers on the CPU while `-ngl 99` offloads nothing.

```
llama-server --list-devices
```

```
Available devices:
  Vulkan0: AMD Radeon RX 550 / 550 Series (RADV POLARIS12) (4096 MiB, 4085 MiB free)
  Vulkan1: AMD Radeon R7 200 Series (RADV OLAND) (2048 MiB, 2038 MiB free)
```

`(none)` means the build has no GPU backend. Fix it:

```
hivv llm install-llama --auto --no-prebuilt
```

`--no-prebuilt` forces a source build with the right `-DGGML_VULKAN=ON`
(or `-DGGML_CUDA=ON` / `-DGGML_HIP=ON`) flag for the card you have.

**If the list comes back empty (or `VK_ERROR_INCOMPATIBLE_DRIVER` in the
log), the build is fine and the *permissions* are wrong.** On Linux the
render nodes are `root:render` mode `0660`: a user outside the `render`
group cannot open them, Vulkan enumerates **0 devices**, and llama.cpp
falls back to the CPU **without failing** — the model loads, answers, and
never mentions the GPU. This is the single most common reason a "GPU
install" quietly runs on the CPU.

```
sudo usermod -aG render,video "$USER"   # then log out and back in
llama-server --list-devices             # should now list your cards
```

The installer runs this for you when it can.

### Which backend is used

| Card | Backend | What it needs |
|---|---|---|
| NVIDIA | CUDA | `nvcc` + the CUDA toolkit |
| NVIDIA, no toolkit | Vulkan | Mesa/NVIDIA's Vulkan driver — nothing else |
| AMD (any generation) | **Vulkan** | `mesa-vulkan-drivers` + `libvulkan1` |
| Intel iGPU | Vulkan | `mesa-vulkan-drivers` + `libvulkan1` |
| Apple | Metal | built in |

Vulkan is the default on Linux because it needs no vendor toolkit and it is
the one backend that reaches **old** AMD cards (Oland, Lexa, Polaris) that
ROCm dropped years ago. `mesa-vulkan-drivers` + `libvulkan1` is all it takes.

On Ubuntu/Debian:

```
sudo apt-get install -y mesa-vulkan-drivers libvulkan1 vulkan-tools
```

`vulkan-tools` gives you `vulkaninfo`, and `vulkaninfo` is what tells HIVV
the **order** the Vulkan loader numbers your cards in. That order is what
`--gpu N` refers to, so without it a pin can land on the wrong card.

### One model per card, or one model across all of them

With two cards, the best use is usually **two models** — one per card, on
two ports. Splitting a single model across both cards is possible, but it
pays a cross-device copy on every layer, which is a bad trade on slow cards.

```
# one model per card
hivv llm serve-llama gemma-4:e2b --gpu 0 --port 8080
hivv llm serve-llama gemma-1b   --gpu 1 --port 8081

# one model across both, weighted by VRAM (4 GB : 2 GB)
hivv llm serve-llama gemma-4:e2b --split 4,2
```

Make it permanent:

```
hivv llm config --set gpu=0          # pin the default server to card 0
hivv llm config --set split=layer --set tensor_split=4,2
hivv restart llm
```

`--gpu N` sets `GGML_VK_VISIBLE_DEVICES` (or `CUDA_VISIBLE_DEVICES` /
`HIP_VISIBLE_DEVICES`) for the server, and the systemd unit carries it, so
the pin survives a reboot.

### Turn it off when you need to

```
hivv llm config --set ngl=0     # force the CPU path
hivv restart llm
```

Or for one run: `HIVV_LLM_NGL=0 hivv restart llm`.

### If the model does not fit

The VRAM gate refuses to start a server that cannot hold the model, and
says what to do:

```
GPU is full: 120/4096 MiB free — llama-server would abort on its first prompt
```

Either free the card (`hivv stop llm`) or pick a smaller model from
`hivv llm gpu` — the "fits:" line only lists models that actually fit.

## 3. Use the hosted hive

Any OpenAI client works:

```bash
curl -s https://hivv.org/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"hello"}]}'
```

Model aliases double as route modes:

| Alias | Meaning |
|---|---|
| `auto` | let the router decide |
| `smart` | highest quality |
| `fast` | lowest latency |
| `cheap` | lowest cost |
| `private` | local/hive only — never leaves your network |

---

## The CLI

The CLI (`hivv`) is pure-stdlib Python 3.8+. It also runs straight from a
clone — no install needed:

```bash
python3 public_html/hivv-cli.py --help
```

### Commands that need no gateway

```bash
hivv fast-scan FILE      # deterministic, AI-free source screen (offline)
hivv doctor              # diagnose this machine
hivv llm detect          # find local model servers
hivv llm suggest         # recommend a model for this hardware
```

`hivv fast-scan` works with **no gateway, no internet, and no Node.js** — it
falls back to a pure-Python scanner with the same rules as the server (a
parity test proves they agree).

```bash
$ hivv fast-scan script.py
  fast-scan  script.py
  verdict   : unsafe   risk 60/100 high
  size      : 31 bytes · 31 chars · 3 lines
  most used : os.system (1x)
  hard findings:
    [critical] shell command execution (1x)
  → needs a real review (run `hivv review script.py` for a signed verdict)
```

### Commands that talk to a gateway

```bash
hivv partner             # the public partner API manifest
hivv partner health      # liveness + local models
hivv partner network     # the live hive roster
hivv chat "..."          # chat
hivv local status        # is a local gateway running?
```

---

## For developers

```bash
cd api && npm install
node --test                        # 113 unit tests
cd .. && python3 -m pytest tests/ -q # 145 regression tests
python3 tests/local_install/test_local_install.py   # clone-and-run gate
python3 tests/test_fast_scan_parity.py             # scanner parity
```

CI runs the clone-and-run test on Linux, macOS, and Windows.

See `CONTRIBUTING.md` and `docs/PARTNER-API.md`.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `node not found` | The setup script installs it for you. If it couldn't, it prints the exact command for your OS — run it, then re-run setup |
| `npm not found` | It ships with Node.js — reinstall Node.js |
| `python not found` | Optional. Only the `hivv` CLI needs it: `sudo apt-get install -y python3` |
| `no local model server found` | Setup offers to install one — answer "yes" at the prompt, or run `hivv llm setup` later |
| GPU exists but every model runs on the CPU | The build can't *open* the cards: you're not in the `render` group. `sudo usermod -aG render,video "$USER"`, log out and back in, then `llama-server --list-devices` should list them. `hivv doctor` says the same thing |
| `PostgreSQL client is not installed` | Only needed for `./setup.sh --db`. Local-first mode needs no database |
| `hivv nodes` shows nothing / my machine is missing | The gateway is not a hive node. Run `hivv start` to register this computer as a bee, then `hivv nodes` again |
| `hivv chat` says nothing | The agent is not running. Check `hivv status`, then `hivv start` |
| gateway won't start | check `$HIVV_DATA_DIR/logs/hivv-local.log` |
| port already in use | `--port 3020` |
| want the old behaviour (DB required) | `./setup.sh --db` |
