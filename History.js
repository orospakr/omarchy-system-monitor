// Graph history: what is kept, at what resolution, and how it is written down.
// Pure functions; HistoryStore.qml owns the state and the file I/O.
//
// Samples are averaged into 30-second rows. A row is the unit on disk, and it
// also feeds one set of coarser buckets per range, sized so every range draws
// a few hundred points however long it is.

var ROW_MS = 30000

// Rows collected before they are written: one small append every 5 minutes.
var FLUSH_ROWS = 10

// Rows held while writes keep failing (a full disk), so memory stays bounded.
var MAX_UNSAVED_ROWS = 240

var RETENTION_DAYS = 7
var DAY_MS = 86400000

// `bucket` 0 means the live samples themselves.
var RANGES = [
  { value: "5m", label: "5m", name: "5 minutes", window: 300000, bucket: 0 },
  { value: "1h", label: "1h", name: "1 hour", window: 3600000, bucket: ROW_MS },
  { value: "1d", label: "1d", name: "1 day", window: DAY_MS, bucket: 300000 },
  { value: "1w", label: "1w", name: "1 week", window: 7 * DAY_MS, bucket: 1800000 }
]

// Column order on disk. Files name their columns, so adding one here does not
// strand what is already written.
var SERIES = ["cpu", "memory", "gpu", "gpumem", "temp", "heat", "gputemp", "netdown", "netup"]

function rangeFor(value) {
  for (var i = 0; i < RANGES.length; i++) if (RANGES[i].value === value) return RANGES[i]
  return RANGES[0]
}

// How far apart two points may be before the line breaks: the machine was off
// or asleep, or the shell was not running. One missing point is let through,
// since a restart can leave a row half filled. Slow refresh settings stretch it.
function gapMs(rangeValue, refreshMs) {
  var spacing = Math.max(rangeFor(rangeValue).bucket, ROW_MS)
  return Math.max(spacing * 2.2, Number(refreshMs || 0) * 2.5)
}

// ---- Live samples ----

function appendSample(points, time, value, windowMs) {
  var next = []
  for (var i = 0; i < points.length; i++) {
    // Points from the future are left over from a clock that was set back.
    if (points[i].time >= time - windowMs && points[i].time < time) next.push(points[i])
  }
  next.push({ time: time, value: value })
  return next
}

// Saved rows in front of the live samples, so a restarted shell does not open
// on an empty five-minute graph.
function seedSamples(points, rows, key, now, windowMs) {
  var first = points.length > 0 ? points[0].time : now
  var seeded = []
  for (var i = 0; i < rows.length; i++) {
    var time = rows[i].time + ROW_MS / 2
    var value = rows[i].values[key]
    if (value === undefined || time < now - windowMs || time >= first) continue
    seeded.push({ time: time, value: value })
  }
  seeded.sort(function(a, b) { return a.time - b.time })
  return seeded.concat(points)
}

// ---- Rows ----

function newRow(time) {
  return { time: Math.floor(time / ROW_MS) * ROW_MS, sums: ({}), counts: ({}) }
}

function addToRow(row, key, value) {
  row.sums[key] = (row.sums[key] || 0) + value
  row.counts[key] = (row.counts[key] || 0) + 1
}

function closeRow(row) {
  var values = ({})
  for (var key in row.sums) values[key] = row.sums[key] / row.counts[key]
  return { time: row.time, values: values }
}

// ---- Buckets ----

function newTier(rangeValue) {
  var range = rangeFor(rangeValue)
  return { window: range.window, bucket: range.bucket, buckets: ({}) }
}

// Order does not matter, so saved days can load after live rows arrive.
function addRowToTier(tier, row, now) {
  if (row.time < now - tier.window - tier.bucket || row.time > now) return
  var index = Math.floor(row.time / tier.bucket)
  var bucket = tier.buckets[index] || (tier.buckets[index] = ({}))
  for (var key in row.values) {
    var value = row.values[key]
    var cell = bucket[key]
    if (!cell) bucket[key] = { sum: value, count: 1, max: value }
    else {
      cell.sum += value
      cell.count++
      if (value > cell.max) cell.max = value
    }
  }
}

function pruneTier(tier, now) {
  var oldest = Math.floor((now - tier.window) / tier.bucket)
  for (var index in tier.buckets) if (Number(index) < oldest) delete tier.buckets[index]
}

// Each point carries the bucket's average and, as `max`, its highest row, so a
// short spike is not lost in half an hour of averaging.
function tierPoints(tier, key, now) {
  var points = []
  var last = Math.floor(now / tier.bucket)
  for (var index = Math.floor((now - tier.window) / tier.bucket); index <= last; index++) {
    var cell = tier.buckets[index] ? tier.buckets[index][key] : undefined
    if (!cell) continue
    points.push({
      time: Math.min(now, (index + 0.5) * tier.bucket),
      value: cell.sum / cell.count,
      max: cell.max
    })
  }
  return points
}

function summarize(points) {
  var sum = 0
  var peak = -1
  for (var i = 0; i < points.length; i++) {
    sum += points[i].value
    var top = points[i].max === undefined ? points[i].value : points[i].max
    if (top > peak) peak = top
  }
  return { average: points.length > 0 ? sum / points.length : -1, peak: peak }
}

// Consecutive runs of points with no gap between them.
function segments(points, maximumGap) {
  var runs = []
  var run = []
  for (var i = 0; i < points.length; i++) {
    if (run.length > 0 && maximumGap > 0 && points[i].time - run[run.length - 1].time > maximumGap) {
      runs.push(run)
      run = []
    }
    run.push(points[i])
  }
  if (run.length > 0) runs.push(run)
  return runs
}

// Round wall-clock moments inside the window, for the rules and labels under a
// graph: minutes, quarter hours, every six hours, or midnights. Built from
// local date fields, so they stay on the hour across a daylight-saving change.
function timeTicks(rangeValue, now) {
  var range = rangeFor(rangeValue)
  var start = now - range.window
  var ticks = []
  var date = new Date(start)
  date.setSeconds(0, 0)
  if (range.value === "1h") date.setMinutes(Math.floor(date.getMinutes() / 15) * 15)
  else if (range.value === "1d") date.setHours(Math.floor(date.getHours() / 6) * 6, 0)
  else if (range.value === "1w") date.setHours(0, 0)
  for (var guard = 0; guard < 32 && date.getTime() <= now; guard++) {
    if (date.getTime() >= start) ticks.push(date.getTime())
    if (range.value === "1h") date.setMinutes(date.getMinutes() + 15)
    else if (range.value === "1d") date.setHours(date.getHours() + 6)
    else if (range.value === "1w") date.setDate(date.getDate() + 1)
    else date.setMinutes(date.getMinutes() + 1)
  }
  return ticks
}

// ---- Files ----
// One file per UTC day, named YYYY-MM-DD.tsv, append only.

function dayFile(time) {
  return new Date(time).toISOString().slice(0, 10) + ".tsv"
}

// Today and the seven days before it: a full week whatever the hour.
function retainedFiles(now) {
  var files = []
  for (var back = RETENTION_DAYS; back >= 0; back--) files.push(dayFile(now - back * DAY_MS))
  return files
}

// The blank line in front ends a row cut short by a crash.
function headerText() {
  return "\n#time\t" + SERIES.join("\t") + "\n"
}

function formatValue(key, value) {
  if (value === undefined || !isFinite(value)) return ""
  return key === "netdown" || key === "netup" ? String(Math.round(value)) : String(Math.round(value * 10) / 10)
}

function formatRow(row) {
  var fields = [String(Math.round(row.time / 1000))]
  for (var i = 0; i < SERIES.length; i++) fields.push(formatValue(SERIES[i], row.values[SERIES[i]]))
  return fields.join("\t") + "\n"
}

// Rows grouped by the file they belong in: [{ file, text }].
function filesFor(rows) {
  var files = []
  for (var i = 0; i < rows.length; i++) {
    var name = dayFile(rows[i].time)
    var last = files[files.length - 1]
    if (!last || last.file !== name) files.push(last = { file: name, text: "" })
    last.text += formatRow(rows[i])
  }
  return files
}

function parseRows(raw) {
  var rows = []
  var columns = []
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    if (lines[i] === "") continue
    var fields = lines[i].split("\t")
    if (fields[0] === "#time") {
      columns = fields.slice(1)
      continue
    }
    var time = Number(fields[0]) * 1000
    // A row must fill its header's columns; anything else was cut short.
    if (columns.length === 0 || !(time > 0) || fields.length !== columns.length + 1) continue
    var values = ({})
    for (var column = 0; column < columns.length; column++) {
      if (fields[column + 1] === "") continue
      var value = Number(fields[column + 1])
      if (isFinite(value) && value >= 0) values[columns[column]] = value
    }
    rows.push({ time: time, values: values })
  }
  return rows
}

// bash -c WRITE_SCRIPT sysmon <dir> <oldest file to keep> [<file> <text>]...
// The files say when the machine was in use and how hard, so they are kept
// private to the user.
var WRITE_SCRIPT = [
  "LC_ALL=C; umask 077; shopt -s nullglob",
  "dir=$1 keep=$2; shift 2",
  'mkdir -p -- "$dir" || exit 1',
  'while (( $# >= 2 )); do printf %s "$2" >> "$dir/$1" || exit 1; shift 2; done',
  'for file in "$dir"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].tsv; do',
  '  [[ ${file##*/} < $keep ]] && rm -f -- "$file"',
  "done",
  "exit 0"
].join("\n")

function writeCommand(directory, rows, now, headedFile) {
  var command = ["bash", "-c", WRITE_SCRIPT, "sysmon", directory, retainedFiles(now)[0]]
  var files = filesFor(rows)
  for (var i = 0; i < files.length; i++) {
    command.push(files[i].file, (files[i].file === headedFile ? "" : headerText()) + files[i].text)
  }
  return command
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    ROW_MS: ROW_MS,
    RANGES: RANGES,
    SERIES: SERIES,
    rangeFor: rangeFor,
    gapMs: gapMs,
    appendSample: appendSample,
    seedSamples: seedSamples,
    newRow: newRow,
    addToRow: addToRow,
    closeRow: closeRow,
    newTier: newTier,
    addRowToTier: addRowToTier,
    pruneTier: pruneTier,
    tierPoints: tierPoints,
    summarize: summarize,
    segments: segments,
    timeTicks: timeTicks,
    dayFile: dayFile,
    retainedFiles: retainedFiles,
    headerText: headerText,
    filesFor: filesFor,
    parseRows: parseRows,
    writeCommand: writeCommand
  }
}
