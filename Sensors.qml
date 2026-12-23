import QtQuick
import Quickshell.Io
import "Sensors.js" as Model

// Readings behind the temperature pages. Like Processes, it samples only while
// a page asks for it (`mode` non-empty).
Item {
  id: root

  // "", "temp" (every sensor in the machine) or "gputemp" (one card).
  property string mode: ""
  property int intervalMs: 2000
  property string pdev: ""
  property bool unified: false
  required property string script

  // A page sliding away keeps its rows, as in Processes.
  property string rowsMode: ""
  property var rows: []
  property var gpuRows: []

  function sample() {
    if (mode === "" || scan.running) return
    scan.scanMode = mode
    scan.command = mode === "gputemp" ? ["bash", script, "gpu", pdev] : ["bash", script, "all"]
    scan.running = true
  }

  onModeChanged: sample()

  Timer {
    interval: Math.max(1000, root.intervalMs)
    repeat: true
    running: root.mode !== ""
    onTriggered: root.sample()
  }

  Process {
    id: scan
    property string scanMode: ""
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var parsed = Model.parseSensors(text)
        root.rows = Model.sensorRows(parsed.groups)
        root.gpuRows = scan.scanMode === "gputemp" ? Model.gpuRows(parsed.gpu, root.unified) : []
        root.rowsMode = scan.scanMode
      }
    }
    // The page changed while this ran: read again for the one now showing.
    onExited: if (root.mode !== "" && scanMode !== root.mode) Qt.callLater(root.sample)
  }
}
