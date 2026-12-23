#!/usr/bin/env bash
# read-sensors.sh all
# read-sensors.sh gpu <pci-address>
#
# Prints every hwmon temperature, or one GPU's temperatures and power, clock,
# voltage, fan and link readings, as tab-separated lines for Sensors.js.
# Builtins only: a Mac's SMC has over a hundred sensors, and a fork for each
# would cost more than the readings. OMARCHY_SYSMON_SYSFS points tests at a
# fixture tree.

sys=${OMARCHY_SYSMON_SYSFS:-/sys}
shopt -s nullglob

# First line of a file into $value, empty when it cannot be read. Tabs would
# break the output format.
value=
get() {
  value=
  { IFS= read -r value < "$1"; } 2>/dev/null
  value=${value//$'\t'/ }
}

temperatures() {
  local chip=$1 input base index name reading label max
  local inputs=("$chip"/temp*_input)
  (( ${#inputs[@]} )) || return
  get "$chip/name"; name=$value
  get "$chip/device/model"
  printf 'chip\t%s\t%s\n' "$name" "$value"
  for input in "${inputs[@]}"; do
    get "$input"; reading=$value
    [[ -n $reading ]] || continue
    base=${input%_input}
    index=${base##*/temp}
    get "${base}_label"; label=$value
    get "${base}_max"; max=$value
    get "${base}_crit"
    printf 'temp\t%s\t%s\t%s\t%s\t%s\n' "$index" "$reading" "$max" "$value" "$label"
  done
}

# Active and highest state from a pp_dpm table: "1: 716Mhz *".
dpm() {
  local line
  active= highest=
  { while IFS= read -r line; do
      [[ $line =~ ([0-9]+)Mhz ]] || continue
      highest=${BASH_REMATCH[1]}
      [[ $line == *\* ]] && active=$highest
    done < "$1"; } 2>/dev/null
}

gpu() {
  local device=$sys/bus/pci/devices/$1 chip reading max clock label path width
  for chip in "$device"/hwmon/hwmon*; do
    temperatures "$chip"

    get "$chip/power1_average"
    [[ -n $value ]] || get "$chip/power1_input"
    if [[ -n $value ]]; then
      reading=$value
      get "$chip/power1_cap"
      printf 'power\t%s\t%s\n' "$reading" "$value"
    fi

    # The live clock where the driver has one, else the table's active state.
    for clock in sclk mclk; do
      dpm "$device/pp_dpm_$clock"
      reading=$active max=$highest
      for path in "$chip"/freq*_label; do
        get "$path"; label=$value
        [[ $label == "$clock" ]] || continue
        get "${path%_label}_input"
        [[ $value =~ ^[0-9]+$ ]] && reading=$(( value / 1000000 ))
      done
      [[ -n $reading ]] && printf 'clock\t%s\t%s\t%s\n' "$clock" "$reading" "$max"
    done

    get "$chip/in0_input"
    [[ -n $value ]] && printf 'volts\t%s\n' "$value"

    # A card with no fan of its own still publishes one, with a maximum of 0.
    get "$chip/fan1_input"; reading=$value
    get "$chip/fan1_max"
    [[ -n $reading && $value != 0 ]] && printf 'fan\t%s\n' "$reading"
  done

  get "$device/current_link_width"; width=$value
  get "$device/current_link_speed"
  [[ -n $value && $value != Unknown* && $width != 0 ]] && printf 'link\t%s\t%s\n' "$value" "$width"
  get "$device/power_dpm_force_performance_level"
  [[ -n $value ]] && printf 'level\t%s\n' "$value"
}

case ${1:-all} in
  all) for chip in "$sys"/class/hwmon/hwmon*; do temperatures "$chip"; done ;;
  gpu) [[ ${2:-} =~ ^[0-9a-fA-F:.]+$ ]] && gpu "$2" ;;
  *) echo "usage: read-sensors.sh all | gpu <pci-address>" >&2; exit 2 ;;
esac
exit 0
