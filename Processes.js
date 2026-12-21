// Per-process readings for the drill-down pages. Pure functions, so the node
// tests can drive them; Processes.qml only feeds in raw text and the clock.

// Process names come from /proc/<pid>/stat, which any process can set to
// anything (prctl PR_SET_NAME). Strip control characters and cap the length
// before they get anywhere near a Text item.
var NAME_LIMIT = 64
// Bounds on what one scan may produce, so a fork bomb or a hostile fdinfo
// cannot balloon the shell's memory.
var MAX_PROCESSES = 8192
var MAX_FDINFO_LINES = 20000

// PF_KTHREAD in /proc/<pid>/stat's flags field.
var KERNEL_THREAD_FLAG = 0x00200000

// Every process's stat line in one read. A fixed string: nothing is
// interpolated into it.
var STAT_SCAN_SCRIPT = "cat /proc/[0-9]*/stat 2>/dev/null"

// The stat lines, then the DRM fdinfo of every file descriptor that points at
// a GPU device node. Resolving the fd links first and reading only those
// fdinfo files costs about a tenth of grepping every fdinfo on the system.
// Only processes this user may ptrace are readable, which is what a desktop
// user wants to see anyway.
var GPU_SCAN_SCRIPT = STAT_SCAN_SCRIPT + "\n" +
  "echo '#fdinfo'\n" +
  "find /proc/[0-9]*/fd -maxdepth 1 -lname '/dev/dri/*' 2>/dev/null" +
  " | sed 's|/fd/|/fdinfo/|'" +
  " | xargs -r grep -s -H -E '^drm-(pdev|client-id|engine-[a-z0-9_]+|resident-vram|memory-vram|total-vram):'"

function sanitizeName(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .slice(0, NAME_LIMIT)
}

// "pid (comm) state ppid ...". comm may itself hold spaces and parentheses,
// so the fields resume after the LAST ")".
function parseStatLine(line) {
  var text = String(line || "")
  var open = text.indexOf("(")
  var close = text.lastIndexOf(")")
  if (open <= 0 || close < open) return null
  var pidText = text.slice(0, open).trim()
  if (!/^[0-9]+$/.test(pidText)) return null
  var pid = Number(pidText)
  if (!(pid > 0)) return null

  // rest[0] is field 3 (state), so field n sits at rest[n - 3].
  var rest = text.slice(close + 2).split(" ")
  if (rest.length < 22) return null
  var flags = Number(rest[6])
  var utime = Number(rest[11])
  var stime = Number(rest[12])
  var rssPages = Number(rest[21])
  if (!isFinite(utime) || !isFinite(stime)) return null

  return {
    pid: pid,
    name: sanitizeName(text.slice(open + 1, close)),
    state: String(rest[0] || ""),
    kernel: isFinite(flags) && (flags & KERNEL_THREAD_FLAG) !== 0,
    ticks: utime + stime,
    start: String(rest[19] || ""),
    rssPages: isFinite(rssPages) && rssPages > 0 ? rssPages : 0
  }
}

// One table from a scan's stat lines. CPU is the share of one thread since
// the previous scan, the way top counts it, so a process pinning a core reads
// 100% however many cores the machine has. The first scan has no previous one
// and reports cpu -1.
//
// The snapshot keys on pid plus start time, so a recycled pid never inherits
// another process's tick count.
function parseProcessTable(raw, previous, nowMs, clockTicks, pageSize) {
  var lines = String(raw || "").split("\n")
  var ticksPerSecond = clockTicks > 0 ? clockTicks : 100
  var bytesPerPage = pageSize > 0 ? pageSize : 4096
  var elapsed = previous && previous.time > 0 ? (nowMs - previous.time) / 1000 : 0
  var usable = elapsed > 0 && elapsed < 30
  var prior = usable ? previous.entries : null

  var entries = ({})
  var rows = []
  for (var i = 0; i < lines.length && rows.length < MAX_PROCESSES; i++) {
    if (lines[i] === "" || lines[i].charAt(0) === "#") continue
    var stat = parseStatLine(lines[i])
    if (!stat) continue
    var key = stat.pid + ":" + stat.start
    entries[key] = stat.ticks
    var cpu = -1
    if (prior && prior[key] !== undefined) {
      var delta = stat.ticks - prior[key]
      cpu = delta >= 0 ? delta / ticksPerSecond / elapsed * 100 : 0
    }
    rows.push({
      pid: stat.pid,
      name: stat.name,
      kernel: stat.kernel,
      cpu: cpu,
      rss: stat.rssPages * bytesPerPage
    })
  }

  return { snapshot: { time: nowMs, entries: entries }, rows: rows, measured: !!prior }
}

// "12 KiB", "2 MiB", "4096" → bytes. Unknown units read as missing.
function parseDrmBytes(value) {
  var match = String(value || "").trim().match(/^([0-9]+)(?:\s*([KMG]iB))?$/)
  if (!match) return -1
  var amount = Number(match[1])
  var unit = match[2] || ""
  if (unit === "KiB") return amount * 1024
  if (unit === "MiB") return amount * 1024 * 1024
  if (unit === "GiB") return amount * 1024 * 1024 * 1024
  return amount
}

// grep -H output, one "/proc/<pid>/fdinfo/<fd>:drm-key:\tvalue" per line.
// Several fds (and, after a fork, several processes) can share one DRM
// client, so clients are keyed on pdev + client-id and claimed by the
// lowest pid that holds them.
function parseDrmClients(raw) {
  var lines = String(raw || "").split("\n")
  var byFd = ({})
  var order = []
  var count = Math.min(lines.length, MAX_FDINFO_LINES)
  for (var i = 0; i < count; i++) {
    var match = lines[i].match(/^\/proc\/([0-9]+)\/fdinfo\/([0-9]+):(drm-[a-z0-9_-]+):\s*(.*)$/)
    if (!match) continue
    var fdKey = match[1] + "/" + match[2]
    var record = byFd[fdKey]
    if (!record) {
      record = { pid: Number(match[1]), pdev: "", clientId: "", engines: ({}), resident: -1, memory: -1, total: -1 }
      byFd[fdKey] = record
      order.push(fdKey)
    }
    var key = match[3]
    var value = match[4]
    if (key === "drm-pdev") record.pdev = value.trim()
    else if (key === "drm-client-id") record.clientId = value.trim()
    else if (key === "drm-resident-vram") record.resident = parseDrmBytes(value)
    else if (key === "drm-memory-vram") record.memory = parseDrmBytes(value)
    else if (key === "drm-total-vram") record.total = parseDrmBytes(value)
    else if (key.indexOf("drm-engine-") === 0) {
      var ns = String(value).trim().match(/^([0-9]+)\s*ns$/)
      // drm-engine-capacity-* is an engine count, not busy time.
      if (ns && key.indexOf("drm-engine-capacity-") !== 0) record.engines[key.slice(11)] = Number(ns[1])
    }
  }

  var clients = ({})
  for (var j = 0; j < order.length; j++) {
    var fd = byFd[order[j]]
    if (fd.clientId === "") continue
    var clientKey = fd.pdev + "|" + fd.clientId
    var existing = clients[clientKey]
    if (existing && existing.pid <= fd.pid) continue
    // Resident VRAM is what actually sits in the card's memory; older
    // kernels only publish drm-memory-vram, and total is the last resort.
    var vram = fd.resident >= 0 ? fd.resident : (fd.memory >= 0 ? fd.memory : fd.total)
    clients[clientKey] = { pid: fd.pid, engines: fd.engines, vram: vram }
  }
  return clients
}

// Per-pid GPU busy share and VRAM from two consecutive client sets. A
// client's busy share is its busiest engine's, so a video decode shows up
// even though the graphics engine sits idle; a process with several clients
// adds them up, capped at 100%.
function summarizeGpu(clients, previous, nowMs) {
  var elapsedNs = previous && previous.time > 0 ? (nowMs - previous.time) * 1e6 : 0
  var usable = elapsedNs > 0 && elapsedNs < 30e9
  var byPid = ({})
  for (var key in clients) {
    var client = clients[key]
    var entry = byPid[client.pid]
    if (!entry) {
      entry = { gpu: usable ? 0 : -1, engine: "", enginePercent: -1, vram: 0 }
      byPid[client.pid] = entry
    }
    if (client.vram > 0) entry.vram += client.vram

    var before = usable && previous.clients ? previous.clients[key] : null
    if (!before) continue
    var best = 0
    var bestEngine = ""
    for (var engine in client.engines) {
      var past = before.engines[engine]
      if (past === undefined) continue
      var share = Math.max(0, client.engines[engine] - past) / elapsedNs * 100
      if (share > best) {
        best = share
        bestEngine = engine
      }
    }
    entry.gpu = Math.min(100, Math.max(0, entry.gpu) + best)
    if (best > entry.enginePercent) {
      entry.enginePercent = best
      entry.engine = bestEngine
    }
  }
  return { snapshot: { time: nowMs, clients: clients }, byPid: byPid, measured: usable }
}

// The scan output is stat lines, then "#fdinfo", then grep's fdinfo lines.
function splitGpuScan(raw) {
  var text = String(raw || "")
  var marker = text.indexOf("\n#fdinfo\n")
  if (marker < 0) {
    if (text.indexOf("#fdinfo\n") === 0) return { stat: "", fdinfo: text.slice(8) }
    return { stat: text, fdinfo: "" }
  }
  return { stat: text.slice(0, marker), fdinfo: text.slice(marker + 9) }
}

// The heaviest `limit` rows by `field`, ignoring rows with nothing to show.
// Ties break on pid so the list does not shuffle between equal readings.
function topRows(rows, field, limit) {
  var picked = []
  for (var i = 0; i < rows.length; i++) {
    var value = Number(rows[i][field])
    if (isFinite(value) && value > 0) picked.push(rows[i])
  }
  picked.sort(function(a, b) {
    var diff = Number(b[field]) - Number(a[field])
    return diff !== 0 ? diff : a.pid - b.pid
  })
  return picked.slice(0, Math.max(0, limit))
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    NAME_LIMIT: NAME_LIMIT,
    STAT_SCAN_SCRIPT: STAT_SCAN_SCRIPT,
    GPU_SCAN_SCRIPT: GPU_SCAN_SCRIPT,
    sanitizeName: sanitizeName,
    parseStatLine: parseStatLine,
    parseProcessTable: parseProcessTable,
    parseDrmBytes: parseDrmBytes,
    parseDrmClients: parseDrmClients,
    summarizeGpu: summarizeGpu,
    splitGpuScan: splitGpuScan,
    topRows: topRows
  }
}
