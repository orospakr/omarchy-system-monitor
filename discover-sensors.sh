#!/bin/bash

shopt -s nullglob

# Overridable so the CPU-temperature and platform-sensor discovery can be
# exercised against fixture hwmon trees, mirroring the DRM root below.
hwmon_root="${OMARCHY_SYSMON_HWMON_ROOT:-/sys/class/hwmon}"

for hwmon in "$hwmon_root"/hwmon*; do
  [[ -r "$hwmon/name" ]] || continue
  IFS= read -r name <"$hwmon/name"
  [[ "$name" == "coretemp" || "$name" == "k10temp" || "$name" == "zenpower" ]] || continue

  selected=""
  for label_file in "$hwmon"/temp*_label; do
    IFS= read -r label <"$label_file"
    if [[ "$label" == "Package id 0" || "$label" == "Tctl" ]]; then
      candidate="${label_file%_label}_input"
      [[ -r "$candidate" ]] && selected="$candidate"
      break
    fi
  done

  if [[ -z "$selected" ]]; then
    for candidate in "$hwmon"/temp*_input; do
      [[ -r "$candidate" ]] && selected="$candidate" && break
    done
  fi

  if [[ -n "$selected" ]]; then
    printf 'cpu_temp\t%s\n' "$selected"
    break
  fi
done

# Apple Silicon (Asahi Linux) publishes no package sensor at all — the SoC's
# die temperatures live in the PMU and never reach sysfs — so x86-only driver
# matching above finds nothing. The SMC hwmon driver instead carries labelled
# platform sensors: peripheral temperatures and power rails, including a
# heatpipe power estimate that tracks the heat the SoC is dissipating. Those
# are listed here so the panel can show every reading that does exist.
#
# The driver name alone does not mean Apple Silicon: a patch series carried by
# T2 kernels moves Intel Macs from applesmc to macsmc_hwmon too, with or without
# a T2 chip. Those have a CPU package sensor, name their sensors differently,
# and have no asahi-fand, so the panel is told which kind of Mac this is. The
# architecture settles it.
machine="${OMARCHY_SYSMON_MACHINE:-$(uname -m)}"

for hwmon in "$hwmon_root"/hwmon*; do
  [[ -r "$hwmon/name" ]] || continue
  IFS= read -r name <"$hwmon/name"
  [[ "$name" == "macsmc_hwmon" ]] || continue

  case "$machine" in
    aarch64|arm64) printf 'mac_platform\tasahi\n' ;;
    x86_64) printf 'mac_platform\tintel\n' ;;
  esac

  for input in "$hwmon"/temp*_input; do
    [[ -r "$input" ]] || continue
    label=""
    label_file="${input%_input}_label"
    if [[ -r "$label_file" ]]; then
      IFS= read -r label <"$label_file"
      # sysfs labels may carry trailing padding; trim whitespace from both
      # ends without touching spaces inside the label itself.
      label="${label#"${label%%[![:space:]]*}"}"
      label="${label%"${label##*[![:space:]]}"}"
    fi
    if [[ -z "$label" ]]; then
      # ".../temp3_input" -> "Temperature 3"
      label="Temperature ${input##*temp}"
      label="${label%_input}"
    fi
    printf 'platform_sensor\t%s\ttemp\t%s\n' "$input" "$label"
  done

  for input in "$hwmon"/power*_input; do
    [[ -r "$input" ]] || continue
    label=""
    label_file="${input%_input}_label"
    if [[ -r "$label_file" ]]; then
      IFS= read -r label <"$label_file"
      label="${label#"${label%%[![:space:]]*}"}"
      label="${label%"${label##*[![:space:]]}"}"
    fi
    if [[ -z "$label" ]]; then
      # ".../power2_input" -> "Power 2"
      label="Power ${input##*power}"
      label="${label%_input}"
    fi
    printf 'platform_sensor\t%s\tpower\t%s\n' "$input" "$label"
  done

  # Fans: the input path plus the driver's RPM window, so the panel can poll
  # live speeds straight from sysfs without shelling out.
  for input in "$hwmon"/fan*_input; do
    [[ -r "$input" ]] || continue
    label=""
    label_file="${input%_input}_label"
    if [[ -r "$label_file" ]]; then
      IFS= read -r label <"$label_file"
      label="${label#"${label%%[![:space:]]*}"}"
      label="${label%"${label##*[![:space:]]}"}"
    fi
    fan_index="${input##*fan}"
    fan_index="${fan_index%_input}"
    [[ -z "$label" ]] && label="Fan $fan_index"
    min=""
    [[ -r "${input%_input}_min" ]] && IFS= read -r min <"${input%_input}_min"
    max=""
    [[ -r "${input%_input}_max" ]] && IFS= read -r max <"${input%_input}_max"
    printf 'fan\t%s\t%s\t%s\t%s\t%s\n' "$input" "$fan_index" "$label" "${min:-0}" "${max:-0}"
  done

  break
done

for block_path in /sys/class/block/*; do
  device="${block_path##*/}"
  [[ -e "$block_path/partition" ]] && continue
  [[ -e "$block_path/device" ]] || continue
  case "$device" in
    loop*|ram*|zram*|fd*|sr*) continue ;;
  esac
  printf 'disk\t%s\n' "$device"
done

# GPU. Vendors expose different subsets, so each sensor is probed on its own
# rather than gated behind one capability:
#
#   amdgpu        gpu_busy_percent, hwmon temperature (temp1_input), mem_info_vram_*
#   i915          hwmon temperature only (temp1_input); no device-wide busy
#                 counter exists in sysfs, utilisation needs the PMU or
#                 per-client fdinfo
#   xe            hwmon temperature only, but as temp2_input: xe's hwmon ABI
#                 numbers package temp starting at 2, there is no temp1 (see
#                 Documentation/ABI/testing/sysfs-driver-intel-xe-hwmon)
#   nouveau       hwmon temperature only (temp1_input)
#   NVIDIA prop.  nothing readable via sysfs at all, not even temperature —
#                 every reading requires NVML (nvidia-smi), which means a
#                 helper process. Deliberately left unsupported rather than
#                 spawning one per sample.
#
# Cards are ranked so one publishing utilisation wins outright, then by video
# memory. That keeps the discrete adapter on hybrid systems without hardcoding
# device IDs, and still reports a temperature-only card when it is all there is.
# Overridable so the discovery logic can be exercised against fixture trees
# that stand in for hardware this machine does not have.
#
# Memory model. A discrete card has VRAM of its own; an integrated GPU shares
# system RAM, and whatever "VRAM" it reports is a slice the firmware set aside
# at boot. The panel treats the two differently, so each card is classified:
#
#   amdgpu APU    the driver gives only APUs a northbridge voltage sensor,
#                 labelled vddnb (the same test omarchy-apply-gpu-memory uses).
#                 VRAM is the carve-out; the GTT is RAM the GPU borrows.
#   Intel iGPU    always the PCI device at 00:02.0, on i915 or xe. Neither
#                 publishes device-wide memory counters.
#   SoC GPUs      a platform (non-PCI) device with a render node: Apple
#                 Silicon's asahi, and the Arm GPUs (panfrost, panthor, msm,
#                 v3d). No device-wide counters either.
#
# Without device-wide counters the panel adds up the per-client DRM fdinfo of
# the card instead (gpu_pdev names it), so such a card is kept even when it
# publishes neither utilisation nor temperature.
drm_root="${OMARCHY_SYSMON_DRM_ROOT:-/sys/class/drm}"

best_rank=-1
best_vram=-1
gpu_busy=""
gpu_temp=""
gpu_vram_used=""
gpu_vram_total=""
gpu_gtt_used=""
gpu_gtt_total=""
gpu_memory_model=""
gpu_pdev=""

amd_apu() { # <device>
  local label
  for label in "$1"/hwmon/hwmon*/in*_label; do
    [[ -r "$label" ]] || continue
    [[ "$(<"$label")" == "vddnb" ]] && return 0
  done
  return 1
}

has_render_node() { # <device>
  local node
  for node in "$1"/drm/renderD*; do
    [[ -e "$node" ]] && return 0
  done
  return 1
}

for card in "$drm_root"/card*; do
  name="${card##*/}"
  [[ "$name" =~ ^card[0-9]+$ ]] || continue
  device="$card/device"
  [[ -d "$device" ]] || continue

  busy=""
  [[ -r "$device/gpu_busy_percent" ]] && busy="$device/gpu_busy_percent"

  # temp1_input covers amdgpu, i915, and nouveau. xe has no temp1 at all —
  # its package sensor starts numbering at temp2 — so that is checked as a
  # fallback rather than a replacement.
  temp=""
  for hwmon in "$device"/hwmon/hwmon*; do
    if [[ -r "$hwmon/temp1_input" ]]; then
      temp="$hwmon/temp1_input"
    elif [[ -r "$hwmon/temp2_input" ]]; then
      temp="$hwmon/temp2_input"
    else
      continue
    fi
    break
  done

  vendor=""
  [[ -r "$device/vendor" ]] && IFS= read -r vendor <"$device/vendor"
  slot="$(basename "$(readlink -f "$device")")"
  model="discrete"
  if [[ "$vendor" == "0x1002" ]]; then
    amd_apu "$device" && model="unified"
  elif [[ "$vendor" == "0x8086" && "$slot" == "0000:00:02.0" ]]; then
    model="unified"
  elif [[ -z "$vendor" ]] && has_render_node "$device"; then
    model="unified"
  fi

  # Nothing readable here — an NVIDIA card on the proprietary driver, or a
  # display-only device. Reporting it would mean a panel full of dashes. A
  # unified GPU still has its clients' fdinfo to add up.
  [[ -n "$busy" || -n "$temp" || "$model" == "unified" ]] || continue

  vram=0
  [[ -r "$device/mem_info_vram_total" ]] && IFS= read -r vram <"$device/mem_info_vram_total"
  [[ "$vram" =~ ^[0-9]+$ ]] || vram=0

  if [[ -n "$busy" ]]; then rank=2; elif [[ -n "$temp" ]]; then rank=1; else rank=0; fi
  if (( rank > best_rank )) || { (( rank == best_rank )) && (( vram > best_vram )); }; then
    best_rank=$rank
    best_vram=$vram
    gpu_busy="$busy"
    gpu_temp="$temp"
    gpu_vram_used=""
    gpu_vram_total=""
    gpu_gtt_used=""
    gpu_gtt_total=""
    [[ -r "$device/mem_info_vram_used" ]] && gpu_vram_used="$device/mem_info_vram_used"
    [[ -r "$device/mem_info_vram_total" ]] && gpu_vram_total="$device/mem_info_vram_total"
    [[ -r "$device/mem_info_gtt_used" ]] && gpu_gtt_used="$device/mem_info_gtt_used"
    [[ -r "$device/mem_info_gtt_total" ]] && gpu_gtt_total="$device/mem_info_gtt_total"
    gpu_memory_model="$model"
    gpu_pdev="$slot"
  fi
done

[[ -n "$gpu_busy" ]] && printf 'gpu_busy\t%s\n' "$gpu_busy"
[[ -n "$gpu_temp" ]] && printf 'gpu_temp\t%s\n' "$gpu_temp"
[[ -n "$gpu_vram_used" ]] && printf 'gpu_vram_used\t%s\n' "$gpu_vram_used"
[[ -n "$gpu_vram_total" ]] && printf 'gpu_vram_total\t%s\n' "$gpu_vram_total"
[[ -n "$gpu_gtt_used" ]] && printf 'gpu_gtt_used\t%s\n' "$gpu_gtt_used"
[[ -n "$gpu_gtt_total" ]] && printf 'gpu_gtt_total\t%s\n' "$gpu_gtt_total"
[[ -n "$gpu_memory_model" ]] && printf 'gpu_memory_model\t%s\n' "$gpu_memory_model"
[[ -n "$gpu_pdev" ]] && printf 'gpu_pdev\t%s\n' "$gpu_pdev"
exit 0
