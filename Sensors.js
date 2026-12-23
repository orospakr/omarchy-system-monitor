// Parsing for read-sensors.sh: every hwmon temperature, grouped by the device
// it belongs to, and the GPU's own power, clock and fan readings.

// Driver name to a title worth reading, in the order groups are listed.
var CHIPS = [
  { match: /^(coretemp|k10temp|zenpower)$/, title: "CPU" },
  { match: /^(amdgpu|radeon|nouveau|i915|xe)$/, title: "GPU" },
  { match: /^(spd5118|jc42)$/, title: "Memory" },
  { match: /^nvme$/, title: "SSD" },
  { match: /^drivetemp$/, title: "Disk" },
  { match: /^(iwlwifi|mt7|ath|rtw|brcm)/, title: "Wi-Fi" },
  { match: /^(enp|eno|ens|eth|r8169|igb|igc|atlantic)/, title: "Ethernet" },
  { match: /^thinkpad$/, title: "ThinkPad" },
  { match: /^acpitz$/, title: "ACPI" }
]

// An SMC lists far more sensors than everything else together: put it last.
var SMC = { match: /^macsmc_hwmon$/, title: "Mac SMC" }

function chipInfo(name) {
  if (SMC.match.test(name)) return { title: SMC.title, rank: 1000 }
  for (var i = 0; i < CHIPS.length; i++) {
    if (CHIPS[i].match.test(name)) return { title: CHIPS[i].title, rank: i }
  }
  return { title: name, rank: CHIPS.length }
}

function milli(text) {
  return /^-?[0-9]+$/.test(text || "") ? Number(text) / 1000 : NaN
}

// Unpopulated slots read 0, and Intel SMCs publish margins below zero beside
// real temperatures. Neither is the temperature of anything.
function plausible(celsius) {
  return celsius > 0 && celsius < 150
}

// SMC keys that sit among the temperatures but measure something else.
var NOT_A_TEMPERATURE = /\b(Relative|Trend|Max Error)\b/

function sensorLabel(label, index) {
  if (!label) return "Sensor " + index
  return label.replace(/ Temperature\b/, "")
}

function parseSensors(raw) {
  var groups = []
  var gpu = { power: -1, powerCap: -1, clocks: [], volts: -1, fan: -1, link: "", level: "" }
  var group = null
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var fields = lines[i].split("\t")
    var number = Number(fields[1])
    if (fields[0] === "chip") {
      var info = chipInfo(fields[1])
      group = { title: info.title, rank: info.rank, order: groups.length, detail: (fields[2] || "").trim(), rows: [] }
      if (info.title === "Ethernet") group.detail = fields[1]
      groups.push(group)
    } else if (fields[0] === "temp" && group) {
      var value = milli(fields[2])
      var label = fields.slice(5).join(" ").trim()
      if (!plausible(value) || NOT_A_TEMPERATURE.test(label)) continue
      // The critical limit when there is one, else the maximum. Drivers fill
      // unset limits with nonsense such as 65261 degrees.
      var limit = milli(fields[4])
      if (!plausible(limit)) limit = milli(fields[3])
      group.rows.push({
        index: number,
        label: sensorLabel(label, fields[1]),
        value: value,
        limit: plausible(limit) ? limit : -1
      })
    } else if (fields[0] === "power" && fields[1] !== "" && number >= 0) {
      gpu.power = number / 1000000
      gpu.powerCap = Number(fields[2]) > 0 ? Number(fields[2]) / 1000000 : -1
    } else if (fields[0] === "clock" && Number(fields[2]) > 0) {
      gpu.clocks.push({ name: fields[1], mhz: Number(fields[2]), max: Number(fields[3]) || -1 })
    } else if (fields[0] === "volts" && number > 0) gpu.volts = number / 1000
    else if (fields[0] === "fan" && fields[1] !== "") gpu.fan = number
    else if (fields[0] === "link") gpu.link = fields[1].replace(/ PCIe$/, "") + " ×" + fields[2]
    else if (fields[0] === "level") gpu.level = fields[1]
  }
  groups = groups.filter(function(entry) { return entry.rows.length > 0 })
  groups.sort(function(a, b) { return a.rank - b.rank || a.order - b.order })
  // The shell lists temp10 before temp2.
  groups.forEach(function(entry) { entry.rows.sort(function(a, b) { return a.index - b.index }) })
  return { groups: groups, gpu: gpu }
}

// Headings and readings as one flat list, for a single Repeater.
function sensorRows(groups) {
  var rows = []
  groups.forEach(function(group) {
    rows.push({ heading: true, title: group.title.toUpperCase(), detail: group.detail })
    group.rows.forEach(function(row) {
      rows.push({ heading: false, label: row.label, value: row.value, limit: row.limit })
    })
  })
  return rows
}

// The GPU readings that exist, as label/value rows. `meter` is a percentage of
// the card's own ceiling, or -1 where it publishes none.
function gpuRows(gpu, unified) {
  var rows = []
  function add(label, value, meter) { rows.push({ label: label, value: value, meter: meter }) }
  function share(value, ceiling) { return ceiling > 0 ? Math.min(100, value * 100 / ceiling) : -1 }

  if (gpu.power >= 0) {
    // On an APU this counter covers the whole package, CPU cores included.
    add(unified ? "Package power" : "Power",
      gpu.power.toFixed(gpu.power < 10 ? 1 : 0) + (gpu.powerCap > 0 ? " / " + Math.round(gpu.powerCap) : "") + " W",
      share(gpu.power, gpu.powerCap))
  }
  gpu.clocks.forEach(function(clock) {
    add(clock.name === "mclk" ? "Memory clock" : "Core clock",
      Math.round(clock.mhz) + (clock.max > 0 ? " / " + Math.round(clock.max) : "") + " MHz",
      share(clock.mhz, clock.max))
  })
  if (gpu.volts > 0) add("Core voltage", gpu.volts.toFixed(2) + " V", -1)
  if (gpu.fan >= 0) add("Fan", Math.round(gpu.fan) + " RPM", -1)
  // An APU reports a link too, but it does not cross a slot.
  if (gpu.link !== "" && !unified) add("PCIe link", gpu.link, -1)
  if (gpu.level !== "") add("Performance level", gpu.level, -1)
  return rows
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { parseSensors: parseSensors, sensorRows: sensorRows, gpuRows: gpuRows }
}
