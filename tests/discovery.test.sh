#!/usr/bin/env bash
# Exercises GPU discovery against fixture sysfs trees, so the vendor matrix is
# verified rather than assumed on machines that only have one kind of card.
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script="$root/discover-sensors.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0

card() { # <tree> <card> [busy] [vram_total] [temp]
  local dir="$work/$1/$2/device"
  mkdir -p "$dir"
  [[ -n "${3:-}" ]] && printf '%s\n' "$3" >"$dir/gpu_busy_percent"
  if [[ -n "${4:-}" ]]; then
    printf '%s\n' "$4" >"$dir/mem_info_vram_total"
    printf '%s\n' "1000" >"$dir/mem_info_vram_used"
  fi
  if [[ -n "${5:-}" ]]; then
    mkdir -p "$dir/hwmon/hwmon0"
    printf '%s\n' "$5" >"$dir/hwmon/hwmon0/temp1_input"
  fi
  return 0
}

check() { # <name> <tree> <key> <expected-substring-or-EMPTY>
  local out actual
  out="$(OMARCHY_SYSMON_DRM_ROOT="$work/$2" bash "$script" | grep "^$3	" || true)"
  actual="${out#*	}"
  if [[ "$4" == "EMPTY" ]]; then
    if [[ -z "$actual" ]]; then echo "  ok   $1: $3 absent"; else
      echo "  FAIL $1: $3 expected absent, got '$actual'"; failures=$((failures+1)); fi
  elif [[ "$actual" == *"$4"* ]]; then
    echo "  ok   $1: $3 -> $actual"
  else
    echo "  FAIL $1: $3 expected '*$4*', got '$actual'"; failures=$((failures+1)); fi
}

# CPU package sensors and Apple Silicon platform sensors live under hwmon, so
# those fixtures override the hwmon root the same way the DRM fixtures do.
hwmon_tree() { # <tree> <hwmon-dir> <driver-name>
  mkdir -p "$work/$1/$2"
  printf '%s\n' "$3" >"$work/$1/$2/name"
}

# The SMC driver is shared by Apple Silicon and Intel Macs and told apart by
# architecture, so that is pinned rather than taken from the test machine.
machine="aarch64"
probe_hw() { # <tree>
  OMARCHY_SYSMON_HWMON_ROOT="$work/$1" OMARCHY_SYSMON_DRM_ROOT="$work/no-cards" \
    OMARCHY_SYSMON_MACHINE="$machine" bash "$script"
}

# Exact-line and key-absent checks compare in pure bash rather than piping
# into grep -q: with pipefail, grep -q's early exit SIGPIPEs the probe and a
# successful match would report as a failure.
expect_line() { # <name> <tree> <exact-line>
  local out line found=0
  out="$(probe_hw "$2")"
  while IFS= read -r line; do
    if [[ "$line" == "$3" ]]; then found=1; break; fi
  done <<<"$out"
  if (( found )); then echo "  ok   $1"; else
    echo "  FAIL $1: expected line '$3'"; failures=$((failures+1)); fi
}

expect_key_absent() { # <name> <tree> <key>
  local out line found=0
  out="$(probe_hw "$2")"
  while IFS= read -r line; do
    if [[ "$line" == "$3"$'\t'* ]]; then found=1; break; fi
  done <<<"$out"
  if (( found )); then
    echo "  FAIL $1: $3 unexpectedly emitted"; failures=$((failures+1)); else
    echo "  ok   $1: $3 absent"; fi
}

echo "AMD hybrid (discrete + integrated) - picks the card with more VRAM"
card amd card0 "100" "536870912"   "35000"
card amd card1 "6"   "17095983104" "28000"
check "amd" amd gpu_busy  "card1"
check "amd" amd gpu_temp  "card1"
check "amd" amd gpu_vram_total "card1"

echo "Intel Arc (no busy counter anywhere) - still reports temperature"
card intel card0 "" "" "40000"
card intel card1 "" "" "52000"
check "intel" intel gpu_busy EMPTY
check "intel" intel gpu_temp "card"
check "intel" intel gpu_vram_total EMPTY

echo "Intel xe (package temp is temp2_input, there is no temp1) - still found"
mkdir -p "$work/xe/card0/device/hwmon/hwmon0"
printf '48000\n' >"$work/xe/card0/device/hwmon/hwmon0/temp2_input"
check "xe" xe gpu_busy EMPTY
check "xe" xe gpu_temp "temp2_input"

echo "Card with both temp1 and temp2 - temp1 wins (amdgpu edge sensor over the rest)"
mkdir -p "$work/temp-precedence/card0/device/hwmon/hwmon0"
printf '30000\n' >"$work/temp-precedence/card0/device/hwmon/hwmon0/temp1_input"
printf '55000\n' >"$work/temp-precedence/card0/device/hwmon/hwmon0/temp2_input"
check "temp-precedence" temp-precedence gpu_temp "temp1_input"

echo "NVIDIA proprietary (nothing readable) - reports nothing at all"
card nvidia card0 "" "" ""
check "nvidia" nvidia gpu_busy EMPTY
check "nvidia" nvidia gpu_temp EMPTY

echo "nouveau alongside AMD - utilisation outranks a temperature-only card"
card mixed card0 ""    ""            "60000"
card mixed card1 "12"  "8589934592"  "45000"
check "mixed" mixed gpu_busy "card1"
check "mixed" mixed gpu_temp "card1"

echo "AMD with less VRAM than a temperature-only card - utilisation still wins"
card rank card0 ""   "34359738368" "60000"
card rank card1 "3"  "8589934592"  "45000"
check "rank" rank gpu_busy "card1"

echo "Discrete AMD - VRAM of its own, GTT reported for spill"
card dgpu card0 "4" "8573157376" "40000"
printf '0x1002\n' >"$work/dgpu/card0/device/vendor"
printf '1000\n' >"$work/dgpu/card0/device/mem_info_gtt_used"
printf '16000000000\n' >"$work/dgpu/card0/device/mem_info_gtt_total"
check "dgpu" dgpu gpu_memory_model "discrete"
check "dgpu" dgpu gpu_gtt_total "card0"

echo "AMD APU - the vddnb sensor marks unified memory, GTT is reported"
card apu card1 "2" "1073741824" "45000"
printf '0x1002\n' >"$work/apu/card1/device/vendor"
printf 'vddgfx\n' >"$work/apu/card1/device/hwmon/hwmon0/in0_label"
printf 'vddnb\n' >"$work/apu/card1/device/hwmon/hwmon0/in1_label"
printf '1000\n' >"$work/apu/card1/device/mem_info_gtt_used"
printf '23805124608\n' >"$work/apu/card1/device/mem_info_gtt_total"
check "apu" apu gpu_memory_model "unified"
check "apu" apu gpu_gtt_used "card1"
check "apu" apu gpu_vram_total "card1"

echo "APU beside a discrete AMD card - the discrete card wins"
card hybrid card0 "1" "536870912" "45000"
printf '0x1002\n' >"$work/hybrid/card0/device/vendor"
printf 'vddnb\n' >"$work/hybrid/card0/device/hwmon/hwmon0/in1_label"
card hybrid card1 "3" "17095983104" "40000"
printf '0x1002\n' >"$work/hybrid/card1/device/vendor"
check "hybrid" hybrid gpu_memory_model "discrete"
check "hybrid" hybrid gpu_busy "card1"

echo "Intel iGPU at 00:02.0 - unified, kept with no busy counter or sensor"
mkdir -p "$work/igpu/devices/0000:00:02.0/drm/renderD128" "$work/igpu/card0"
printf '0x8086\n' >"$work/igpu/devices/0000:00:02.0/vendor"
ln -s "$work/igpu/devices/0000:00:02.0" "$work/igpu/card0/device"
check "igpu" igpu gpu_memory_model "unified"
check "igpu" igpu gpu_pdev "0000:00:02.0"
check "igpu" igpu gpu_busy EMPTY

echo "Apple Silicon - display card skipped, the asahi render device kept"
mkdir -p "$work/asahi/devices/display-subsystem/drm/card0" "$work/asahi/card0"
ln -s "$work/asahi/devices/display-subsystem" "$work/asahi/card0/device"
mkdir -p "$work/asahi/devices/206400000.gpu/drm/renderD128" "$work/asahi/card1"
ln -s "$work/asahi/devices/206400000.gpu" "$work/asahi/card1/device"
check "asahi" asahi gpu_memory_model "unified"
check "asahi" asahi gpu_pdev "206400000.gpu"
check "asahi" asahi gpu_vram_total EMPTY

echo "coretemp - Package id 0 label wins over bare temp inputs"
hwmon_tree coretemp hwmon0 coretemp
printf 'Package id 0\n' >"$work/coretemp/hwmon0/temp1_label"
printf '45000\n' >"$work/coretemp/hwmon0/temp1_input"
printf '47000\n' >"$work/coretemp/hwmon0/temp2_input"
expect_line "coretemp package sensor" coretemp \
  "$(printf 'cpu_temp\t%s/hwmon0/temp1_input' "$work/coretemp")"
expect_key_absent "coretemp emits no platform sensors" coretemp platform_sensor
machine="x86_64"
expect_key_absent "an ordinary x86 machine is no Mac" coretemp mac_platform
machine="aarch64"

echo "macsmc_hwmon - labelled temps and power rails become platform sensors"
hwmon_tree macsmc hwmon2 macsmc_hwmon
printf 'NAND Flash Temperature  \n' >"$work/macsmc/hwmon2/temp1_label"
printf '38500\n' >"$work/macsmc/hwmon2/temp1_input"
printf '45000\n' >"$work/macsmc/hwmon2/temp2_input"
printf '29970000\n' >"$work/macsmc/hwmon2/power1_input"
printf 'Total System Power\n' >"$work/macsmc/hwmon2/power1_label"
printf 'Fan 1 \n' >"$work/macsmc/hwmon2/fan1_label"
printf '2417\n' >"$work/macsmc/hwmon2/fan1_input"
printf '1200\n' >"$work/macsmc/hwmon2/fan1_min"
printf '5779\n' >"$work/macsmc/hwmon2/fan1_max"
expect_line "macsmc labelled temp with trailing padding trimmed" macsmc \
  "$(printf 'platform_sensor\t%s/hwmon2/temp1_input\ttemp\tNAND Flash Temperature' "$work/macsmc")"
expect_line "macsmc unlabelled temp gets a numbered fallback" macsmc \
  "$(printf 'platform_sensor\t%s/hwmon2/temp2_input\ttemp\tTemperature 2' "$work/macsmc")"
expect_line "macsmc power rail keeps its label" macsmc \
  "$(printf 'platform_sensor\t%s/hwmon2/power1_input\tpower\tTotal System Power' "$work/macsmc")"
expect_line "macsmc fan record carries index, label and bounds" macsmc \
  "$(printf 'fan\t%s/hwmon2/fan1_input\t1\tFan 1\t1200\t5779' "$work/macsmc")"
expect_key_absent "macsmc emits no cpu_temp (there is no package sensor)" macsmc cpu_temp
expect_line "macsmc on aarch64 is Apple Silicon" macsmc "$(printf 'mac_platform\tasahi')"

echo "Intel Mac - macsmc_hwmon on x86_64, alongside coretemp"
machine="x86_64"
hwmon_tree mixed-hwmon hwmon0 coretemp
printf 'Package id 0\n' >"$work/mixed-hwmon/hwmon0/temp1_label"
printf '52000\n' >"$work/mixed-hwmon/hwmon0/temp1_input"
hwmon_tree mixed-hwmon hwmon3 macsmc_hwmon
printf 'WiFi/BT Module Temp\n' >"$work/mixed-hwmon/hwmon3/temp1_label"
printf '45000\n' >"$work/mixed-hwmon/hwmon3/temp1_input"
expect_line "macsmc on x86_64 is an Intel Mac, not Asahi" mixed-hwmon "$(printf 'mac_platform\tintel')"
expect_line "mixed coretemp still wins cpu_temp" mixed-hwmon \
  "$(printf 'cpu_temp\t%s/hwmon0/temp1_input' "$work/mixed-hwmon")"
expect_line "mixed macsmc still lists its sensors" mixed-hwmon \
  "$(printf 'platform_sensor\t%s/hwmon3/temp1_input\ttemp\tWiFi/BT Module Temp' "$work/mixed-hwmon")"

echo
if (( failures == 0 )); then echo "all discovery fixtures passed"; else
  echo "$failures failing check(s)"; exit 1; fi
