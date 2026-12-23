pragma Singleton
import QtQuick
import Quickshell
import Quickshell.Io
import "History.js" as History

// Graph history shared by every copy of the widget. The bar makes one per
// monitor, so keeping this in the widget would mean a writer per monitor.
//
// It has no timer once loaded: rows close and get written on the back of the
// samples the widget already takes, so recording adds no wakeups. Up to five
// minutes of rows wait in memory; a crash or power cut loses those, a normal
// restart writes them out on the way down.
//
// The files get a directory of their own rather than one under
// ~/.local/state/omarchy, where the shell's file watchers wake for any write.
Singleton {
  id: root

  readonly property string directory: (Quickshell.env("XDG_STATE_HOME") || Quickshell.env("HOME") + "/.local/state")
    + "/harshith.system-monitor/history"

  // The range every graph shows, shared so they stay in step.
  property string range: "5m"

  // Bumped, with the moment it happened, whenever the buckets change.
  property int revision: 0
  property double revisionMs: Date.now()
  property double lastSampleMs: 0

  component Series: QtObject { property var live: [] }

  readonly property var series: ({
    cpu: cpuSeries, memory: memorySeries, gpu: gpuSeries, gpumem: gpuMemorySeries,
    temp: tempSeries, heat: heatSeries, gputemp: gpuTempSeries,
    netdown: netDownSeries, netup: netUpSeries
  })
  Series { id: cpuSeries }
  Series { id: memorySeries }
  Series { id: gpuSeries }
  Series { id: gpuMemorySeries }
  Series { id: tempSeries }
  Series { id: heatSeries }
  Series { id: gpuTempSeries }
  Series { id: netDownSeries }
  Series { id: netUpSeries }

  // Changed in place; bindings follow `revision`.
  readonly property var tiers: ({
    "1h": History.newTier("1h"),
    "1d": History.newTier("1d"),
    "1w": History.newTier("1w")
  })

  property var openRow: null
  property var unsaved: []
  property int flushAt: History.FLUSH_ROWS
  // The day file this session has already put a header in.
  property string headedFile: ""
  property int feeders: 0

  readonly property double endMs: range === "5m" ? lastSampleMs : revisionMs

  function points(key) {
    if (range === "5m") return series[key].live
    return revision >= 0 ? History.tierPoints(tiers[range], key, revisionMs) : []
  }

  function record(key, value) {
    if (!isFinite(value) || value < 0) return
    var now = Date.now()
    var entry = series[key]
    // Two monitors sample the same machine twice; one reading is enough.
    var last = entry.live.length > 0 ? entry.live[entry.live.length - 1].time : 0
    if (now >= last && now - last < 900) return
    entry.live = History.appendSample(entry.live, now, value, History.rangeFor("5m").window)
    lastSampleMs = now

    var next = History.newRow(now)
    if (openRow && openRow.time !== next.time) finishRow(now)
    if (!openRow) openRow = next
    History.addToRow(openRow, key, value)
  }

  function finishRow(now) {
    var row = History.closeRow(openRow)
    openRow = null
    for (var name in tiers) {
      History.addRowToTier(tiers[name], row, now)
      History.pruneTier(tiers[name], now)
    }
    revisionMs = now
    revision++
    unsaved.push(row)
    if (unsaved.length > History.MAX_UNSAVED_ROWS) unsaved.shift()
    if (unsaved.length >= flushAt) flush()
  }

  function flush() {
    if (unsaved.length === 0 || writer.running) return
    writer.rows = unsaved
    unsaved = []
    writer.command = History.writeCommand(directory, writer.rows, Date.now(), headedFile)
    writer.running = true
  }

  // The last widget is going: the shell is restarting, or the plugin was
  // disabled. A Process would die with this object, so hand the write over.
  function release() {
    feeders--
    if (feeders > 0) return
    if (openRow) unsaved.push(History.closeRow(openRow))
    openRow = null
    if (unsaved.length === 0) return
    Quickshell.execDetached(History.writeCommand(directory, unsaved, Date.now(), headedFile))
    unsaved = []
    headedFile = ""
  }

  Process {
    id: writer
    property var rows: []
    onExited: function(exitCode) {
      if (exitCode === 0) {
        root.headedFile = History.dayFile(rows[rows.length - 1].time)
        root.flushAt = History.FLUSH_ROWS
      } else {
        // Keep the rows and try again a batch later, not on every row.
        root.unsaved = rows.concat(root.unsaved).slice(-History.MAX_UNSAVED_ROWS)
        root.flushAt = Math.min(History.MAX_UNSAVED_ROWS, root.unsaved.length + History.FLUSH_ROWS)
      }
      rows = []
    }
  }

  // ---- Loading ----
  // A day at a time with a pause between, after the bar is up, so parsing a
  // week never holds up a frame for long.
  property var filesToLoad: History.retainedFiles(Date.now())

  Timer {
    id: loadTimer
    interval: 1500
    running: true
    onTriggered: {
      interval = 60
      loader.path = root.directory + "/" + root.filesToLoad[0]
    }
  }

  function loadNext() {
    filesToLoad = filesToLoad.slice(1)
    if (filesToLoad.length > 0) loadTimer.restart()
    else loader.path = ""
  }

  FileView {
    id: loader
    path: ""
    watchChanges: false
    printErrors: false
    onLoaded: {
      if (path === "") return
      var now = Date.now()
      var rows = History.parseRows(text())
      for (var i = 0; i < rows.length; i++)
        for (var name in root.tiers) History.addRowToTier(root.tiers[name], rows[i], now)
      var recent = rows.filter(function(row) { return row.time > now - History.rangeFor("5m").window })
      if (recent.length > 0) {
        for (var key in root.series)
          root.series[key].live = History.seedSamples(root.series[key].live, recent, key, now, History.rangeFor("5m").window)
      }
      root.revisionMs = now
      root.revision++
      root.loadNext()
    }
    onLoadFailed: if (path !== "") root.loadNext()
  }
}
