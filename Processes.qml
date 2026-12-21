import QtQuick
import Quickshell.Io
import "Processes.js" as Procs

// Process list behind a drill-down page. It samples only while a page asks
// for it (`mode` non-empty), so the closed widget never forks for it.
//
//   cpu, memory — one `cat` of every /proc/<pid>/stat
//   gpu, vram   — that, plus the DRM fdinfo of each GPU file descriptor
Item {
  id: root

  // "" stops sampling. Otherwise the page being shown: cpu, memory, gpu, vram.
  property string mode: ""
  property int intervalMs: 2000
  property int rowLimit: 12
  // The card the GPU pages are about (drm-pdev); "" keeps every card's clients.
  property string pdev: ""
  // Which fdinfo memory regions count as GPU memory; null means all of them.
  // See Processes.js clientMemory.
  property var memoryRegions: ["vram"]

  // For bindings only. Handlers and functions test `mode` itself: inside
  // onModeChanged these bindings may not have caught up with the new mode yet.
  readonly property bool active: mode !== ""

  // Sorted for `rowsMode`. A page compares that against its own route, so a
  // page sliding away keeps its last list instead of blanking mid-motion.
  property var rows: []
  property string rowsMode: ""
  property int processCount: 0
  // CPU and GPU shares need two scans; until the second lands the page says
  // it is still measuring rather than listing zeros.
  property bool measured: false

  property int pageSize: 4096
  property int clockTicks: 100
  property bool sysconfLoaded: false
  property var cpuSnapshot: null
  property var gpuSnapshot: null

  function isGpuMode(value) {
    return value === "gpu" || value === "vram"
  }

  function sample() {
    if (mode === "") return
    if (!sysconfLoaded && !sysconfProc.running) sysconfProc.running = true
    if (scanProc.running) return
    scanProc.scanMode = mode
    scanProc.command = ["sh", "-c", isGpuMode(mode) ? Procs.GPU_SCAN_SCRIPT : Procs.STAT_SCAN_SCRIPT]
    scanProc.running = true
  }

  function handleScan(raw) {
    var scanMode = scanProc.scanMode
    var now = Date.now()
    var gpuScan = isGpuMode(scanMode)
    var parts = gpuScan ? Procs.splitGpuScan(raw) : { stat: raw, fdinfo: "" }

    var table = Procs.parseProcessTable(parts.stat, cpuSnapshot, now, clockTicks, pageSize)
    cpuSnapshot = table.snapshot
    processCount = table.rows.length

    var field = scanMode === "memory" ? "rss" : "cpu"
    var ready = scanMode === "memory" || table.measured
    var source = table.rows

    if (gpuScan) {
      var clients = Procs.clientsForDevice(Procs.parseDrmClients(parts.fdinfo), pdev)
      var summary = Procs.summarizeGpu(clients, gpuSnapshot, now, memoryRegions)
      gpuSnapshot = summary.snapshot
      var names = ({})
      for (var i = 0; i < table.rows.length; i++) names[table.rows[i].pid] = table.rows[i]
      source = []
      for (var pid in summary.byPid) {
        var entry = summary.byPid[pid]
        var proc = names[pid]
        source.push({
          pid: Number(pid),
          name: proc ? proc.name : "",
          kernel: proc ? proc.kernel : false,
          gpu: entry.gpu,
          engine: entry.engine,
          vram: entry.vram
        })
      }
      field = scanMode === "vram" ? "vram" : "gpu"
      ready = scanMode === "vram" || summary.measured
    }

    // Only a scan taken for a page may fill one. A page that switched routes
    // while this scan ran drops it and scans again for the page now showing.
    if (scanMode === "") return
    if (mode !== "" && scanMode !== mode) {
      primeTimer.restart()
      return
    }
    measured = ready
    rows = ready ? Procs.topRows(source, field, rowLimit) : []
    rowsMode = scanMode
    // Shares need a scan to compare against; take it soon rather than leave
    // the page saying "Measuring…" for a whole interval.
    if (!ready && mode !== "") primeTimer.restart()
  }

  onModeChanged: {
    if (mode === "") return
    if (mode !== rowsMode) {
      rows = []
      measured = false
    }
    sample()
  }

  Timer {
    id: primeTimer
    interval: 500
    onTriggered: root.sample()
  }

  Timer {
    interval: Math.max(1000, root.intervalMs)
    repeat: true
    running: root.active
    onTriggered: root.sample()
  }

  Process {
    id: sysconfProc
    command: ["getconf", "-a"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var lines = String(text).split("\n")
        for (var i = 0; i < lines.length; i++) {
          var match = lines[i].match(/^(PAGESIZE|CLK_TCK)\s+([0-9]+)$/)
          if (!match) continue
          if (match[1] === "PAGESIZE") root.pageSize = Number(match[2])
          else root.clockTicks = Number(match[2])
        }
        root.sysconfLoaded = true
      }
    }
  }

  Process {
    id: scanProc
    // The page this run was started for.
    property string scanMode: ""
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: root.handleScan(text)
    }
  }
}
