const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")
const History = require("../History.js")

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0)
const MINUTE = 60000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function row(time, values) {
  return { time: time, values: values }
}

function scratch(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sysmon-history-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function run(command) {
  return spawnSync(command[0], command.slice(1), { encoding: "utf8" })
}

test("samples within thirty seconds average into one row", () => {
  const open = History.newRow(NOW + 12345)
  History.addToRow(open, "cpu", 10)
  History.addToRow(open, "cpu", 30)
  History.addToRow(open, "memory", 50)
  assert.deepEqual(History.closeRow(open), row(NOW, { cpu: 20, memory: 50 }))
})

test("live samples keep the window and drop points from a clock set back", () => {
  const points = [
    { time: NOW - 6 * MINUTE, value: 1 },
    { time: NOW - MINUTE, value: 2 },
    { time: NOW + HOUR, value: 3 }
  ]
  assert.deepEqual(History.appendSample(points, NOW, 4, 5 * MINUTE).map((p) => p.value), [2, 4])
})

test("saved rows go in front of live samples without overlapping them", () => {
  const live = [{ time: NOW - MINUTE, value: 9 }]
  const rows = [
    row(NOW - 30000, { cpu: 1 }),
    row(NOW - 3 * MINUTE, { cpu: 2 }),
    row(NOW - 4 * MINUTE, { cpu: 3 }),
    row(NOW - 2 * MINUTE, { memory: 4 }),
    row(NOW - 10 * MINUTE, { cpu: 5 })
  ]
  assert.deepEqual(History.seedSamples(live, rows, "cpu", NOW, 5 * MINUTE).map((p) => p.value), [3, 2, 9])
})

test("every range has a bounded number of points", () => {
  for (const range of History.RANGES.filter((entry) => entry.bucket > 0)) {
    const tier = History.newTier(range.value)
    for (let time = NOW - range.window; time < NOW; time += History.ROW_MS) {
      History.addRowToTier(tier, row(time, { cpu: 50 }), NOW)
    }
    const points = History.tierPoints(tier, "cpu", NOW)
    assert.ok(points.length >= 100 && points.length <= 400, `${range.value}: ${points.length}`)
    assert.ok(points.every((point) => point.time <= NOW && point.value === 50))
  }
})

test("a bucket keeps its peak beside its average", () => {
  const tier = History.newTier("1w")
  const start = NOW - HOUR
  History.addRowToTier(tier, row(start, { cpu: 90 }), NOW)
  History.addRowToTier(tier, row(start + MINUTE, { cpu: 10 }), NOW)
  History.addRowToTier(tier, row(start + 2 * MINUTE, { cpu: 20 }), NOW)
  const points = History.tierPoints(tier, "cpu", NOW)
  assert.equal(points.length, 1)
  assert.equal(points[0].value, 40)
  assert.equal(points[0].max, 90)
  assert.deepEqual(History.summarize(points), { average: 40, peak: 90 })
  assert.deepEqual(History.summarize([]), { average: -1, peak: -1 })
})

test("rows load in any order and ones outside the window are ignored", () => {
  const rows = [
    row(NOW - 2 * HOUR, { cpu: 1 }),
    row(NOW - MINUTE, { cpu: 2 }),
    row(NOW - 2 * MINUTE, { cpu: 3 }),
    row(NOW + HOUR, { cpu: 4 })
  ]
  const tier = History.newTier("1h")
  for (const entry of rows) History.addRowToTier(tier, entry, NOW)
  assert.deepEqual(History.tierPoints(tier, "cpu", NOW).map((p) => p.value), [3, 2])
})

test("pruning drops buckets that have left the window", () => {
  const tier = History.newTier("1h")
  History.addRowToTier(tier, row(NOW - 30 * MINUTE, { cpu: 1 }), NOW)
  History.pruneTier(tier, NOW)
  assert.equal(Object.keys(tier.buckets).length, 1)
  History.pruneTier(tier, NOW + HOUR)
  assert.equal(Object.keys(tier.buckets).length, 0)
})

test("a line breaks where nothing was recorded", () => {
  const points = [0, 1, 2, 9, 10].map((minute) => ({ time: NOW + minute * MINUTE, value: minute }))
  assert.deepEqual(History.segments(points, 2 * MINUTE).map((run) => run.length), [3, 2])
  assert.deepEqual(History.segments(points, 0).map((run) => run.length), [5])
  assert.deepEqual(History.segments([], MINUTE), [])
})

test("one missing point is not a gap, two are, and slow refreshes stretch it", () => {
  const size = History.rangeFor("1d").bucket
  assert.ok(History.gapMs("1d", 5000) > 2 * size)
  assert.ok(History.gapMs("1d", 5000) < 3 * size)
  assert.ok(History.gapMs("1h", 60000) > 2 * 60000)
})

test("time ticks fall on round local times inside the window", () => {
  for (const range of History.RANGES) {
    const ticks = History.timeTicks(range.value, NOW + 12345)
    assert.ok(ticks.length >= 3 && ticks.length <= 8, `${range.value}: ${ticks.length}`)
    assert.ok(ticks.every((tick) => tick >= NOW + 12345 - range.window && tick <= NOW + 12345))
    assert.ok(ticks.every((tick) => new Date(tick).getSeconds() === 0))
  }
  assert.ok(History.timeTicks("1h", NOW).every((tick) => new Date(tick).getMinutes() % 15 === 0))
  assert.ok(History.timeTicks("1d", NOW).every((tick) => new Date(tick).getHours() % 6 === 0))
  assert.ok(History.timeTicks("1w", NOW).every((tick) => new Date(tick).getHours() === 0))
})

test("weekly ticks stay on midnight across a daylight-saving change", () => {
  const script = `const H = require(${JSON.stringify(path.join(__dirname, "../History.js"))});
    const ticks = H.timeTicks("1w", new Date(2026, 2, 11, 12).getTime());
    process.exit(ticks.length === 7 && ticks.every((t) => new Date(t).getHours() === 0) ? 0 : 1)`
  const result = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, TZ: "America/Toronto" } })
  assert.equal(result.status, 0)
})

test("rows survive the trip to disk and back", (t) => {
  const directory = path.join(scratch(t), "new", "history")
  const rows = [
    row(NOW, { cpu: 12.34, memory: 50, netdown: 1234.6 }),
    row(NOW + 30000, { heat: 7.5 })
  ]
  assert.equal(run(History.writeCommand(directory, rows, NOW, "")).status, 0)
  const file = path.join(directory, "2026-12-23.tsv")
  assert.deepEqual(History.parseRows(fs.readFileSync(file, "utf8")), [
    row(NOW, { cpu: 12.3, memory: 50, netdown: 1235 }),
    row(NOW + 30000, { heat: 7.5 })
  ])
  // A record of when the machine was in use is nobody else's business.
  assert.equal(fs.statSync(file).mode & 0o077, 0)
  assert.equal(fs.statSync(directory).mode & 0o077, 0)
})

test("later writes append, with one header per session", (t) => {
  const directory = scratch(t)
  run(History.writeCommand(directory, [row(NOW, { cpu: 1 })], NOW, ""))
  run(History.writeCommand(directory, [row(NOW + 30000, { cpu: 2 })], NOW, "2026-12-23.tsv"))
  run(History.writeCommand(directory, [row(NOW + 60000, { cpu: 3 })], NOW, ""))
  const text = fs.readFileSync(path.join(directory, "2026-12-23.tsv"), "utf8")
  assert.equal(text.match(/#time/g).length, 2)
  assert.deepEqual(History.parseRows(text).map((r) => r.values.cpu), [1, 2, 3])
})

test("a batch over midnight UTC lands in both days", () => {
  const midnight = Date.UTC(2026, 11, 24)
  const files = History.filesFor([row(midnight - 30000, { cpu: 1 }), row(midnight, { cpu: 2 })])
  assert.deepEqual(files.map((entry) => entry.file), ["2026-12-23.tsv", "2026-12-24.tsv"])
})

test("writing deletes only day files older than a week", (t) => {
  const directory = scratch(t)
  const keep = ["2026-12-16.tsv", "2026-12-22.tsv", "notes.txt", "2020-01-01.tsv.bak"]
  const drop = ["2026-12-15.tsv", "2025-12-31.tsv"]
  for (const name of keep.concat(drop)) fs.writeFileSync(path.join(directory, name), "x")
  assert.equal(run(History.writeCommand(directory, [row(NOW, { cpu: 1 })], NOW, "")).status, 0)
  assert.deepEqual(fs.readdirSync(directory).sort(), keep.concat("2026-12-23.tsv").sort())
  assert.equal(History.retainedFiles(NOW).length, 8)
  assert.equal(History.retainedFiles(NOW)[0], "2026-12-16.tsv")
})

test("a failed write says so, so the rows are kept", (t) => {
  const blocker = path.join(scratch(t), "file")
  fs.writeFileSync(blocker, "")
  assert.notEqual(run(History.writeCommand(blocker, [row(NOW, { cpu: 1 })], NOW, "")).status, 0)
})

test("damaged and foreign lines are skipped", () => {
  const seconds = NOW / 1000
  const text = [
    `${seconds}\t99\t99`,            // before any header
    "#time\tcpu\tfuture",
    `${seconds}\t10\t5`,
    `${seconds}\t10`,                // cut short
    "garbage",
    `${seconds + 30}\tnope\t`,
    `${seconds + 60}\t-5\t6`
  ].join("\n")
  assert.deepEqual(History.parseRows(text), [
    row(NOW, { cpu: 10, future: 5 }),
    row(NOW + 30000, {}),
    row(NOW + 60000, { future: 6 })
  ])
  assert.deepEqual(History.parseRows(""), [])
})
