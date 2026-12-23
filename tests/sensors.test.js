const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")
const Sensors = require("../Sensors.js")

const SCRIPT = path.join(__dirname, "../read-sensors.sh")
const PDEV = "0000:03:00.0"

// Writes { "relative/path": "contents" } under a fresh fixture root.
function sysfs(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sysmon-sensors-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(root, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, contents + "\n")
  }
  return root
}

function read(root, ...args) {
  const result = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, OMARCHY_SYSMON_SYSFS: root }
  })
  assert.equal(result.stderr, "")
  assert.equal(result.status, 0)
  return Sensors.parseSensors(result.stdout)
}

test("every chip is listed, named, and put in a useful order", (t) => {
  const { groups } = read(sysfs(t, {
    "class/hwmon/hwmon0/name": "macsmc_hwmon",
    "class/hwmon/hwmon0/temp1_input": "30000",
    "class/hwmon/hwmon0/temp1_label": "Memory Proximity Temperature (TM0P)",
    "class/hwmon/hwmon1/name": "nvme",
    "class/hwmon/hwmon1/device/model": "KINGSTON SNV3S1000G      ",
    "class/hwmon/hwmon1/temp1_input": "33850",
    "class/hwmon/hwmon1/temp1_label": "Composite",
    "class/hwmon/hwmon1/temp1_max": "74850",
    "class/hwmon/hwmon1/temp1_crit": "79850",
    "class/hwmon/hwmon2/name": "k10temp",
    "class/hwmon/hwmon2/temp1_input": "45500",
    "class/hwmon/hwmon2/temp1_label": "Tctl",
    "class/hwmon/hwmon3/name": "mystery",
    "class/hwmon/hwmon3/temp1_input": "40000",
    "class/hwmon/hwmon4/name": "AC"
  }), "all")
  assert.deepEqual(groups.map((group) => group.title), ["CPU", "SSD", "mystery", "Mac SMC"])
  assert.equal(groups[1].detail, "KINGSTON SNV3S1000G")
  assert.deepEqual(groups[1].rows[0], { index: 1, label: "Composite", value: 33.85, limit: 79.85 })
  assert.equal(groups[2].rows[0].label, "Sensor 1")
  assert.equal(groups[3].rows[0].label, "Memory Proximity (TM0P)")
})

test("empty slots, margins and nonsense limits are left out", (t) => {
  const { groups } = read(sysfs(t, {
    "class/hwmon/hwmon0/name": "thinkpad",
    "class/hwmon/hwmon0/temp1_input": "45000",
    "class/hwmon/hwmon0/temp1_max": "65261850",
    "class/hwmon/hwmon0/temp2_input": "0",
    "class/hwmon/hwmon0/temp3_input": "-60515",
    "class/hwmon/hwmon0/temp4_input": "1300",
    "class/hwmon/hwmon0/temp4_label": "CPU PECI Die Temperature Max Error (TC0J)",
    "class/hwmon/hwmon1/name": "acpitz",
    "class/hwmon/hwmon1/temp1_input": "0"
  }), "all")
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0].rows, [{ index: 1, label: "Sensor 1", value: 45, limit: -1 }])
})

test("sensors sort by number, not by name", (t) => {
  const files = { "class/hwmon/hwmon0/name": "coretemp" }
  for (const index of [1, 2, 10]) files[`class/hwmon/hwmon0/temp${index}_input`] = "40000"
  const { groups } = read(sysfs(t, files), "all")
  assert.deepEqual(groups[0].rows.map((row) => row.index), [1, 2, 10])
})

test("a discrete card reports power, clocks, voltage, fan and link", (t) => {
  const device = `bus/pci/devices/${PDEV}`
  const hwmon = `${device}/hwmon/hwmon6`
  const { groups, gpu } = read(sysfs(t, {
    [`${hwmon}/name`]: "amdgpu",
    [`${hwmon}/temp1_input`]: "38000",
    [`${hwmon}/temp1_label`]: "edge",
    [`${hwmon}/temp1_crit`]: "100000",
    [`${hwmon}/power1_input`]: "42000000",
    [`${hwmon}/power1_cap`]: "210000000",
    [`${hwmon}/freq1_input`]: "625000000",
    [`${hwmon}/freq1_label`]: "sclk",
    [`${hwmon}/in0_input`]: "750",
    [`${hwmon}/fan1_input`]: "1200",
    [`${hwmon}/fan1_max`]: "3300",
    [`${device}/pp_dpm_sclk`]: "0: 852Mhz *\n1: 1250Mhz",
    [`${device}/pp_dpm_mclk`]: "0: 167Mhz *\n1: 786Mhz",
    [`${device}/current_link_speed`]: "8.0 GT/s PCIe",
    [`${device}/current_link_width`]: "16",
    [`${device}/power_dpm_force_performance_level`]: "auto"
  }), "gpu", PDEV)
  assert.equal(groups[0].rows[0].limit, 100)
  assert.deepEqual(Sensors.gpuRows(gpu, false), [
    { label: "Power", value: "42 / 210 W", meter: 20 },
    { label: "Core clock", value: "625 / 1250 MHz", meter: 50 },
    { label: "Memory clock", value: "167 / 786 MHz", meter: 16700 / 786 },
    { label: "Core voltage", value: "0.75 V", meter: -1 },
    { label: "Fan", value: "1200 RPM", meter: -1 },
    { label: "PCIe link", value: "8.0 GT/s ×16", meter: -1 },
    { label: "Performance level", value: "auto", meter: -1 }
  ])
})

test("an APU's package power and link are described as what they are", (t) => {
  const device = `bus/pci/devices/${PDEV}`
  const { gpu } = read(sysfs(t, {
    [`${device}/hwmon/hwmon5/name`]: "amdgpu",
    [`${device}/hwmon/hwmon5/temp1_input`]: "41000",
    [`${device}/hwmon/hwmon5/power1_input`]: "4000000",
    [`${device}/current_link_speed`]: "8.0 GT/s PCIe",
    [`${device}/current_link_width`]: "16"
  }), "gpu", PDEV)
  assert.deepEqual(Sensors.gpuRows(gpu, true), [{ label: "Package power", value: "4.0 W", meter: -1 }])
})

test("a card's missing fan and an unknown GPU show nothing", (t) => {
  const root = sysfs(t, {
    [`bus/pci/devices/${PDEV}/hwmon/hwmon6/name`]: "amdgpu",
    [`bus/pci/devices/${PDEV}/hwmon/hwmon6/fan1_input`]: "0",
    [`bus/pci/devices/${PDEV}/hwmon/hwmon6/fan1_max`]: "0"
  })
  assert.deepEqual(Sensors.gpuRows(read(root, "gpu", PDEV).gpu, false), [])
  assert.deepEqual(read(root, "gpu", "0000:99:00.0").groups, [])
  assert.deepEqual(read(root, "gpu", "../../etc").groups, [])
})

test("groups flatten into headings and readings", () => {
  const rows = Sensors.sensorRows([{ title: "Wi-Fi", detail: "", rows: [{ label: "Sensor 1", value: 40, limit: -1 }] }])
  assert.deepEqual(rows, [
    { heading: true, title: "WI-FI", detail: "" },
    { heading: false, label: "Sensor 1", value: 40, limit: -1 }
  ])
})
