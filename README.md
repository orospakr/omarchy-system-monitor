# System Monitor for Omarchy

[![Omarchy 4.0+](https://img.shields.io/badge/Omarchy-4.0%2B-c6aa75?style=flat-square)](https://omarchy.org/manual/shell-plugins/)
[![Validate](https://img.shields.io/github/actions/workflow/status/orospakr/omarchy-system-monitor/validate.yml?branch=main&style=flat-square&label=validate)](https://github.com/orospakr/omarchy-system-monitor/actions/workflows/validate.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-6aa6b2?style=flat-square)](LICENSE)

A low-overhead dashboard for the Omarchy bar. System Monitor reads Linux
metrics directly from `/proc` and `/sys`, so it stays responsive without a
background daemon or telemetry service.

> [!NOTE]
> This is [orospakr](https://github.com/orospakr)'s fork of
> [Harshith292002/omarchy-system-monitor](https://github.com/Harshith292002/omarchy-system-monitor).
> It adds [drill-down pages](#drill-down-pages): click a tile to see the
> processes or sensors behind the number. It keeps a week of
> [graph history](#graph-history), and it shows
> [GPU memory](#gpu-memory-discrete-and-unified) the way each kind of GPU
> actually uses it: VRAM on a discrete card, a share of system RAM on an
> integrated one. The plugin id is
> unchanged (`harshith.system-monitor`), so it replaces an installed copy of
> the original in place.

![System Monitor dashboard preview](preview.png)

<p align="center"><sub>Built from a live Omarchy capture; system identifiers anonymized.</sub></p>

## Highlights

- Adaptive bar widget that can show CPU, memory, GPU, or both
- Expandable dashboard for CPU, RAM, temperature, load, and uptime
- Drill-down pages: the CPU, Memory, GPU, and GPU memory tiles slide in a
  page listing the processes behind each number; the temperature tiles list
  every sensor in the machine, or the GPU's power, clocks, and sensors
- Graphs over 5 minutes, 1 hour, 1 day, or 1 week, saved across restarts
- GPU memory shown per kind of GPU: VRAM on a discrete card; on an AMD APU,
  Intel iGPU, or Apple Silicon, the share of system RAM the GPU holds, with
  the driver's cap marked on the meter
- Platform sensor section on Apple Silicon (Asahi): every labelled SMC
  temperature and power rail, since no SoC die sensor exists there
- Intel Macs on a `macsmc` kernel: SMC temperatures and power, live fan
  speeds, and what `t2fanrd` is doing with them
- Fan control on Apple Silicon (optional, via the `asahi-fanctl` helper):
  live RPMs, SMC/Auto plus Quiet, Boost, Full, and custom heatpipe-power
  curve presets
- Bar `Temp` mode: heatpipe watts on Asahi (`HEAT`), package °C elsewhere
  (`TEMP`); never selected by Adaptive
- GPU utilization, temperature, and memory, with per-sensor vendor fallbacks
- CPU, memory, and GPU history with per-core utilization
- Mirrored network throughput history on a shared scale
- Automatic disk discovery with live read and write rates
- Root, swap, and every mounted local disk in one capacity section, discovered automatically
- Configurable refresh intervals and warning thresholds
- Native Omarchy styling with no bundled theme or hard-coded palette

<p align="center">
  <img src="docs/screenshots/system-monitor-panel.png" alt="System Monitor panel with CPU, memory, temperature, network, disk throughput, and a capacity section listing the root filesystem, swap, and an auto-discovered boot partition" width="485">
</p>

## Drill-down pages

Every tile carries a `›`. Click one (or move the cursor onto it with the
arrow keys and press `Enter`) and its page slides in over the dashboard: the
live reading, its [history](#graph-history), and what is behind it. For CPU,
Memory, GPU, and GPU memory that is the twelve processes that account for it;
for the temperatures it is the sensors. The back button, `Esc`, `←` or
`Backspace` slides back.

<p align="center">
  <img src="docs/screenshots/drilldown-tiles.png" alt="The dashboard's tile rows: CPU, Memory, Temp, GPU, GPU Temp and GPU MEM tiles each show a chevron marking them as clickable. GPU MEM has a tick on its meter where the driver's cap falls" width="380">
</p>

<table>
  <tr>
    <td><img src="docs/screenshots/drilldown-cpu.png" alt="CPU page: overall load, two-minute history, and the busiest processes as a share of one thread" width="380"></td>
    <td><img src="docs/screenshots/drilldown-memory.png" alt="Memory page: used and swap totals, history, and the processes with the most resident memory" width="380"></td>
  </tr>
  <tr>
    <td valign="top"><img src="docs/screenshots/drilldown-gpu.png" alt="GPU page: card load, temperature and shared memory, history, and the processes keeping the GPU busy" width="380"></td>
    <td valign="top"><img src="docs/screenshots/drilldown-gpu-memory.png" alt="GPU Memory page on an AMD APU, tagged UNIFIED: GPU memory as a share of all RAM with the driver's cap, history, and the processes holding the most VRAM plus GTT" width="380"></td>
  </tr>
  <tr>
    <td valign="top"><img src="docs/screenshots/drilldown-temperature.png" alt="Temperature page: a week of CPU package temperature with gaps where the machine was off, then every sensor grouped by device, with the limit beside those that publish one" width="380"></td>
    <td valign="top"><img src="docs/screenshots/drilldown-gpu-temperature.png" alt="GPU Temperature page: a day of history, then package power, clocks, voltage, performance level and the GPU's sensors" width="380"></td>
  </tr>
</table>

<p align="center"><sub>The history in the two temperature pages is sample data.</sub></p>

| Page | Ranked by |
| --- | --- |
| CPU | CPU time since the last sample as a share of one thread, the way `top` counts it, so a process pinning a core reads 100% whatever the core count. A thread at 95% or more is drawn in the warning color. |
| Memory | Resident memory (RSS) |
| GPU | The process's busiest GPU engine over the last sample, so video decode counts as well as graphics |
| VRAM / GPU Memory | Resident GPU memory: VRAM on a discrete card; VRAM plus GTT on an AMD APU; every memory region the driver reports elsewhere |

The other two pages list readings rather than processes:

| Page | Lists |
| --- | --- |
| Temperature (Heat on Asahi) | Every temperature in `/sys/class/hwmon`, grouped by device: CPU, GPU, SSD, network, and on a Mac the SMC's. A sensor's own critical limit is shown and colors its meter, where it publishes one. Empty slots, and SMC keys that are margins rather than temperatures, are left out |
| GPU Temperature | The card's power against its cap, core and memory clocks, voltage, fan, PCIe link, and performance level, whichever it publishes, then its own temperature sensors. On an APU the power figure covers the whole package, CPU included |

Kernel threads are shown in brackets. The GPU and GPU memory pages read DRM
`fdinfo`, which the kernel only shows for processes you own; that covers
the compositor and your apps. Per-process GPU shares are measured over the
sample interval while the card's own figure is instantaneous, so the two
need not add up.

Process lists cost nothing until a page is on screen. While one is, the
panel takes one snapshot per open-refresh interval (2 s by default): a single
read of every `/proc/<pid>/stat` for CPU and memory, plus the `fdinfo` of
GPU file descriptors on the GPU and GPU memory pages. The temperature pages
read their sensors at the same interval. Closing the page or the panel stops
it.

## Graph history

Every graph has a small `5m` `1h` `1d` `1w` control. They move together, so
two graphs on screen always cover the same stretch of time; the keys `1` to
`4` do the same. Lines break where nothing was recorded because the machine
was off or asleep.

| Range | One point per | Kept as |
| --- | --- | --- |
| 5 minutes | sample | in memory |
| 1 hour | 30 seconds | average |
| 1 day | 5 minutes | average, and the highest 30 seconds |
| 1 week | 30 minutes | average, and the highest 30 seconds |

On a drill-down page the faint band above the line is that highest reading, so
a short spike still shows on a week's graph.

CPU, memory, GPU, GPU memory, both temperatures, and network throughput are
saved in `~/.local/state/harshith.system-monitor/history` (or under
`$XDG_STATE_HOME`), one tab-separated file per UTC day, readable only by you.
Files older than a week are deleted. A day is about 160 KB.

Recording adds no wakeups. It runs off the samples the widget already takes,
averages them into 30-second rows, and appends ten rows at a time, so there is
one small write every five minutes and no forced sync. A normal shell restart
saves what is still in memory; a crash or power cut loses up to five minutes.

Where the driver has no memory counters (Intel iGPUs, Apple Silicon), GPU
memory is only recorded while the panel is open, because reading it means
scanning every process.

## GPU memory: discrete and unified

A discrete card has VRAM of its own, and running out of it is what makes
games stutter. An integrated GPU has none. Whatever "VRAM" it reports is a
slice of RAM the firmware set aside at boot, and the GPU borrows ordinary RAM
beyond that through the GTT. A VRAM percentage means little there. On an AMD
APU with a 1 GiB carve-out, the slice sits at 80% all day without anything
going wrong. So the tile changes with the kind of GPU:

| | Discrete (Radeon, Arc) | Unified (AMD APU, Intel iGPU, Apple Silicon) |
| --- | --- | --- |
| Tile | **VRAM**: share of the card's VRAM | **GPU MEM**: share of all system RAM the GPU holds |
| Detail | used / VRAM | used / total RAM (MemTotal plus the carve-out Linux never sees) |
| Meter mark | none | a tick where the driver's cap falls (amdgpu: carve-out plus GTT size) |
| Warning colours | against VRAM | against the cap, the point where allocations start failing |
| Page summary | adds VRAM spilled into system RAM (GTT) | adds the cap |
| Page tag | DISCRETE | UNIFIED |

The kind is detected per card at startup. An AMD APU is recognised by its
`vddnb` voltage sensor, which amdgpu gives only APUs (the same test
`omarchy-apply-gpu-memory` uses). Intel integrated graphics is always PCI
`00:02.0`. A non-PCI device with a render node is an SoC GPU such as Apple
Silicon's `asahi`. On a hybrid laptop the discrete card wins, as before.

On an AMD APU the figures come from `mem_info_vram_*` and `mem_info_gtt_*`.
Omarchy raises the GTT cap from half of RAM to all of RAM but 8 GiB
(`ttm.pages_limit`), so on a 32 GB machine the tick sits near 74%. Intel
iGPUs and Apple Silicon publish no device-wide memory counters, so there the
tile adds up the DRM `fdinfo` of the card's clients. That covers only
processes you own, counts a buffer shared between two processes twice, and
has no cap to mark. The Apple Silicon path follows the generic DRM `fdinfo`
format and has not yet been tried on a Mac. If the driver reports no memory
there, the tile stays hidden.

## Install

System Monitor requires Omarchy 4.0 or newer with shell plugin support.

```sh
omarchy plugin add https://github.com/orospakr/omarchy-system-monitor.git --enable
```

The shell normally picks up the plugin immediately. If the widget does not
appear, restart it once:

```sh
omarchy restart shell
```

## Use

| Action | Result |
| --- | --- |
| Left-click | Open or close the dashboard |
| Right-click | Cycle `Adaptive` → `CPU` → `Memory` → `Both` → `Icon` (`GPU` is added to the cycle automatically when a card publishes a utilization counter) |
| Middle-click | Open `btop` |
| Click a tile | Slide in that metric's page: its live reading, its history, and the processes or sensors behind it |
| `5m` `1h` `1d` `1w` beside a graph, or `1`–`4` | Set the time range of every graph |
| `Esc`, `←` or `Backspace` on a page | Back to the dashboard (`Esc` on the dashboard closes it) |
| `R` while open | Refresh metrics now |
| `B` while open | Open `btop` |

Arrow keys move the cursor across the drill-down tiles and the action row;
`Enter` opens the highlighted one. A keybind can open a page directly:

```sh
omarchy-shell harshith.system-monitor drill cpu   # or memory, temp, gpu, gputemp, vram (the GPU memory page)
omarchy-shell harshith.system-monitor range 1d    # or 5m, 1h, 1w
```

Adaptive mode displays whichever of CPU or memory is currently under more
pressure. Warning and critical colors follow the active Omarchy theme.

## Metrics

| Area | Source |
| --- | --- |
| CPU, per-core load, and uptime | `/proc/stat`, `/proc/loadavg`, `/proc/uptime` |
| Memory and swap | `/proc/meminfo` |
| Network throughput | `/proc/net/route`, `/proc/net/dev` |
| Disk throughput | `/proc/diskstats` and `/sys/class/block` |
| CPU temperature | `/sys/class/hwmon` (`coretemp`, `k10temp`, or `zenpower`) |
| Platform sensors and fans (Apple Silicon and Intel Macs) | `/sys/class/hwmon` (`macsmc_hwmon` labelled temps, power rails and fans) |
| Fan daemon (T2 Macs) | `/etc/t2fand.conf`, `/run/t2fand.pid` |
| GPU load, temperature, and memory | `/sys/class/drm/card*/device` (`gpu_busy_percent`, `hwmon`, `mem_info_vram_*`, `mem_info_gtt_*`); DRM `fdinfo` for unified GPUs without memory counters |
| Temperature pages | every `/sys/class/hwmon/*/temp*_input`; the GPU's `power1_*`, `freq*`, `in0`, `fan1`, `pp_dpm_*`, and `current_link_*` |
| Filesystem capacity | `df -P -k -l -T` |
| Processes (drill-down pages only) | `/proc/<pid>/stat` for CPU (share of one thread, like `top`) and resident memory; DRM `fdinfo` of each GPU file descriptor for per-process GPU engine time and resident GPU memory |

Temperature is shown when a supported package sensor is available. Apple
Silicon Macs on Asahi have none — the SoC's die temperatures live in the PMU,
not sysfs — so the headline tile there shows heatpipe power (the SMC's
estimate of the watts the SoC is dissipating; it tracks the warmth you feel
and drives the fan curves), the SENSORS section lists every labelled
`macsmc_hwmon` reading, and the bar tint follows heatpipe watts and the
hottest platform temperature. Disk
activity aggregates physical devices and ignores loop, RAM, zram, floppy, and
optical devices.

The capacity section lists the root filesystem, swap, and every other local
disk `df` reports. Pseudo filesystems (tmpfs, overlay, squashfs, and so on)
and network mounts are excluded by an on-disk-type allowlist, and subvolumes
or bind mounts on one device are shown once. Removable drives appear and
disappear as they are mounted. Nothing to configure.

Each GPU tile is gated on its own sensor, because vendors expose different
subsets:

| Driver | Utilization | Temperature | GPU memory |
| --- | --- | --- | --- |
| `amdgpu` | yes | yes (`temp1_input`) | yes: VRAM, or VRAM plus GTT on an APU |
| `i915` (Intel, pre-Arc) | no | yes, kernel 6.12+ (`temp1_input`) | integrated only, from `fdinfo` |
| `xe` (Intel, Arc/Meteor Lake/Lunar Lake+) | no | yes, kernel 6.15+ (`temp2_input` — `xe` has no `temp1`) | integrated only, from `fdinfo` |
| `asahi` (Apple Silicon) | no | no | from `fdinfo` (untested) |
| `nouveau` | no | yes (`temp1_input`) | no |
| NVIDIA proprietary | no | no | no |

Only `amdgpu` publishes a device-wide utilization counter in sysfs. Intel
exposes utilization through the PMU or per-client `fdinfo`, both of which need
either elevated capabilities or per-process accounting. The NVIDIA proprietary
driver doesn't register a `hwmon` device at all — not even for temperature —
so every reading, utilization included, requires NVML (`nvidia-smi`). Reading
any of these would mean spawning a helper process on every sample, which this
plugin deliberately avoids, so a card that cannot be read is left out rather
than reported as idle, and NVIDIA is unsupported outright.

A card with a temperature sensor but no utilization counter still gets a
section, showing just the tiles it can fill. When nothing is readable, the
panel keeps its original layout untouched.

Cards are ranked so one publishing utilization wins outright, then by video
memory, which picks the discrete adapter on hybrid systems without hard-coding
device identifiers. Two temperature-only cards in one machine — an Intel iGPU
next to an Arc card, for instance — cannot currently be told apart, and the
first is used.

## Intel Macs

T2 kernels now drive the SMC with `macsmc_hwmon`, the same driver Asahi uses,
so the panel gets SENSORS and FANS sections there too. The driver's ACPI
backend is meant for every Intel Mac, but this has only been tried on an
iMac Pro, which has a T2. The two kinds of Mac are told apart by architecture,
because little else carries over: an Intel Mac has a CPU package sensor, so
there is no HEAT tile, and the `asahi-fanctl` presets below do not apply.

Kernels that still use the older `applesmc` driver for Intel Macs get neither
section; the panel does not read it.

The FANS section is read-only. When [`t2fanrd`](https://github.com/sharpenedblade/T2FanRD)
is running it says so, and shows each fan's speed, its target, and the
temperatures the daemon ramps it between. To change those, edit
`/etc/t2fand.conf` and restart `t2fanrd`.

SENSORS starts with memory, SSD, chipset, power supply, and package and system
power, whichever of them the Mac publishes. "Show all sensors" lists the rest,
which on an iMac Pro is over a hundred, many of them targets and limits
rather than readings.

## Fan control (Apple Silicon, optional)

On Asahi machines the panel grows a FANS section when the `asahi-fanctl`
helper and its `asahi-fand` systemd daemon are installed. Nothing is
required for the monitoring features — without the helper the section
simply explains that control is unavailable.

| Preset | Behavior |
| --- | --- |
| Auto | Fans are handed back to the SMC's automatic curve (Apple's firmware) |
| Quiet | Idles at the fan minimum, ramps from 6 W, capped at ~65% of range |
| Boost | Audible ~30% floor even at idle, 100% of range by 14 W |
| Full | Maximum RPM |
| Custom | Your own curve: RPM scales between two bounds as heatpipe power crosses a watt window, with an optional always-at-least floor |

The presets are deliberately far apart — Quiet and Boost differ by more
than 1200 RPM at idle. Live RPM rows show the effect of a preset change
immediately. The sensors section charts the thermal headline (heatpipe
watts on Asahi, package temperature elsewhere) over the chosen time range.

### Heatpipe power (definition)

On Apple Silicon under Asahi, **heatpipe power** is the SMC’s estimate of
how many watts the SoC is dumping through its heatpipes. It is **not** die
temperature (°C) and **not** chassis skin temperature — those die sensors
are not exposed in sysfs. The HEAT tile and optional bar `Temp` mode show
this value because it is the best available proxy for SoC thermal load and
the same input the fan curves follow.

Why heatpipe power and not CPU temperature: Asahi does not expose SoC die
temperatures — they live in the PMU. The SMC's heatpipe power reading is an
estimate of the heat the SoC is dissipating, which makes it the best
available proxy for how hard the chip is working.

Safety model, in order: any platform sensor at or above the critical
threshold (default 70°C, `CRITICAL_TEMP_C` in `/etc/asahi-fand.conf`)
forces maximum RPM and sends a notification; stopping or crashing the
daemon hands every fan back to the SMC (`ExecStopPost`); and a suspend hook
restores automatic control before sleep. While a preset other than Auto is
active the SMC does **not** manage the fans — the bar widget tints to say
so.

The helper is invoked through a targeted sudoers rule
(`NOPASSWD: /usr/local/bin/asahi-fanctl`); it validates every argument
(mode whitelist, per-fan RPM bounds) before touching sysfs.

## Configure

Open **Setup → Plugins → System Monitor** to change these values:

| Setting | Default | Range or behavior |
| --- | ---: | --- |
| Bar display | Adaptive | `Adaptive`, `CPU`, `Memory`, `GPU`, `Both`, or `Icon` (glyph only; still tints at warning/critical) |
| Closed refresh | 5 s | 2–60 seconds |
| Open refresh | 2 s | 1–10 seconds |
| Warning threshold | 80% | 50–95% |
| Critical threshold | 95% | 60–100% |
| Network interface | Automatic | Leave empty to follow the default route |

## Update

```sh
omarchy plugin update harshith.system-monitor --yes
```

## Remove

```sh
omarchy plugin remove harshith.system-monitor --yes
```

Removing the plugin removes its widget and checkout. It does not change system
packages or files outside Omarchy's plugin configuration. The saved graph
history stays behind; delete it with
`rm -r ~/.local/state/harshith.system-monitor`.

## Dependencies and privacy

There are no third-party packages or services to install. The plugin uses
`bash` and `df`, plus `cat`, `find`, `xargs`, `grep` and `getconf` for the
drill-down pages, all part of a standard Omarchy installation. `btop` is
optional and is only launched when you request it.

All monitoring stays on-device. The plugin does not use the network, collect
credentials, or send telemetry. It keeps two things on disk: the widget
configuration managed by Omarchy in `~/.config/omarchy/shell.json`, and a week
of [graph history](#graph-history), which holds readings only, never process
names.

## Development

Validate the manifest and run the model tests from a checkout:

```sh
omarchy plugin validate .
node --test tests/
bash tests/discovery.test.sh
```

Changes inside an installed plugin directory normally hot-reload. Restart the
shell if a QML component remains cached:

```sh
omarchy restart shell
```

## License

[MIT](LICENSE) © 2026 Harshith Chennupati.
