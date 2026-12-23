import QtQuick
import "History.js" as History

// Rolling time-series plot with two shapes:
//
//   single — `points` drawn as a line over an optional fill, growing up from
//            the bottom edge. Optional `gridLevels` draw faint rules at
//            fractions of full scale so a mostly-idle chart still reads as
//            "lots of headroom" rather than "empty box".
//
//   mirror — `points` above a center axis and `mirrorPoints` below it, on one
//            shared scale. Used for the send/receive pairs so direction
//            survives the trip to the screen instead of being summed away.
//
// `fixedMaximum` pins the vertical scale so the caller can label the chart
// with the same number it was drawn against; leave it <= 0 to auto-scale to
// the window peak. `minimum` is the value at the bottom edge.
//
// Points further apart than `gapMs` are not joined up: nothing was measured in
// between. Points that carry a `max` (averaged buckets) get a faint band from
// the average up to it, on single charts with `showPeaks` set.
Canvas {
  id: root

  property var points: []
  property var mirrorPoints: null
  property color lineColor: "white"
  property color mirrorLineColor: lineColor
  property color fillColor: Qt.rgba(lineColor.r, lineColor.g, lineColor.b, 0.14)
  property color mirrorFillColor: Qt.rgba(mirrorLineColor.r, mirrorLineColor.g, mirrorLineColor.b, 0.14)
  property color gridColor: Qt.rgba(lineColor.r, lineColor.g, lineColor.b, 0.10)
  property var gridLevels: []
  property bool dashed: false
  property real lineWidth: 1.5
  property real fixedMaximum: -1
  property real minimum: 0
  property int windowMs: 300000
  // Time at the right edge, so overlaid charts line up; 0 uses the newest point.
  property double endMs: 0
  property real gapMs: 0
  property bool showPeaks: false
  // Times to mark with a vertical rule.
  property var timeRules: []

  readonly property bool mirrored: mirrorPoints !== null && mirrorPoints !== undefined

  antialiasing: true
  onPointsChanged: requestPaint()
  onMirrorPointsChanged: requestPaint()
  onLineColorChanged: requestPaint()
  onMirrorLineColorChanged: requestPaint()
  onFixedMaximumChanged: requestPaint()
  onMinimumChanged: requestPaint()
  onWindowMsChanged: requestPaint()
  onEndMsChanged: requestPaint()
  onTimeRulesChanged: requestPaint()
  onWidthChanged: requestPaint()
  onHeightChanged: requestPaint()

  function newestTime(list) {
    return (list && list.length > 0) ? Number(list[list.length - 1].time) : 0
  }

  function peakValue(list) {
    var peak = 0
    if (!list) return peak
    for (var i = 0; i < list.length; i++) {
      var value = Number(list[i].value)
      if (isFinite(value) && value > peak) peak = value
    }
    return peak
  }

  function drawGrid(ctx, axis, span, oldest) {
    ctx.strokeStyle = gridColor
    ctx.lineWidth = 1
    for (var rule = 0; rule < timeRules.length; rule++) {
      var x = Math.round((Number(timeRules[rule]) - oldest) * width / windowMs) + 0.5
      if (x < 1 || x > width - 1) continue
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, height)
      ctx.stroke()
    }
    if (mirrored) {
      var center = Math.round(axis) + 0.5
      ctx.beginPath()
      ctx.moveTo(0, center)
      ctx.lineTo(width, center)
      ctx.stroke()
      return
    }
    for (var i = 0; i < gridLevels.length; i++) {
      var level = Math.max(0, Math.min(1, Number(gridLevels[i])))
      var y = Math.round(axis - level * span) + 0.5
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(width, y)
      ctx.stroke()
    }
  }

  // `direction` is -1 for series that grow upward from the axis, +1 for the
  // mirrored half that grows downward.
  function drawSeries(ctx, list, oldest, maximum, axis, span, direction, stroke, fill, dash) {
    if (!list || list.length === 0) return
    var runs = History.segments(list, gapMs)

    function pointX(point) {
      return Math.max(0, Math.min(width, (Number(point.time) - oldest) * width / windowMs))
    }
    function valueY(raw) {
      var value = Number(raw)
      if (!isFinite(value) || value < minimum) value = minimum
      return axis + direction * Math.min(1, (value - minimum) / (maximum - minimum)) * span
    }

    ctx.lineWidth = lineWidth
    // Mitred joins would draw a one-sample spike taller than it was.
    ctx.lineJoin = "round"
    for (var r = 0; r < runs.length; r++) {
      var run = runs[r]
      var last = run.length - 1
      var i

      // A lone reading between two gaps has no line to draw: mark the spot.
      if (last === 0) {
        if (list.length === 1 && gapMs <= 0) continue
        ctx.fillStyle = stroke
        ctx.fillRect(pointX(run[0]) - lineWidth / 2, valueY(run[0].value) - lineWidth / 2, lineWidth, lineWidth)
        continue
      }

      ctx.fillStyle = fill
      ctx.beginPath()
      ctx.moveTo(pointX(run[0]), axis)
      for (i = 0; i <= last; i++) ctx.lineTo(pointX(run[i]), valueY(run[i].value))
      ctx.lineTo(pointX(run[last]), axis)
      ctx.closePath()
      ctx.fill()

      if (showPeaks && run[0].max !== undefined) {
        ctx.beginPath()
        ctx.moveTo(pointX(run[0]), valueY(run[0].value))
        for (i = 0; i <= last; i++) ctx.lineTo(pointX(run[i]), valueY(run[i].max))
        for (i = last; i >= 0; i--) ctx.lineTo(pointX(run[i]), valueY(run[i].value))
        ctx.closePath()
        ctx.fill()
      }

      if (ctx.setLineDash) ctx.setLineDash(dash ? [3, 3] : [])
      ctx.beginPath()
      ctx.moveTo(pointX(run[0]), valueY(run[0].value))
      for (i = 1; i <= last; i++) ctx.lineTo(pointX(run[i]), valueY(run[i].value))
      ctx.strokeStyle = stroke
      ctx.stroke()
      if (ctx.setLineDash) ctx.setLineDash([])
    }
  }

  onPaint: {
    var ctx = getContext("2d")
    ctx.reset()
    ctx.clearRect(0, 0, width, height)
    if (width <= 0 || height <= 0) return

    var newest = endMs > 0 ? endMs : Math.max(newestTime(points), mirrored ? newestTime(mirrorPoints) : 0)
    if (newest <= 0) return
    var oldest = newest - windowMs

    var maximum = fixedMaximum
    if (!(maximum > 0)) {
      maximum = Math.max(peakValue(points), mirrored ? peakValue(mirrorPoints) : 0) * 1.12
    }
    if (!(maximum > minimum)) maximum = minimum + 1

    var axis = mirrored ? height / 2 : height - 1
    var span = mirrored ? (height / 2 - 1) : (height - 2)

    drawGrid(ctx, axis, span, oldest)
    if (mirrored)
      drawSeries(ctx, mirrorPoints, oldest, maximum, axis, span, 1, mirrorLineColor, mirrorFillColor, false)
    drawSeries(ctx, points, oldest, maximum, axis, span, -1, lineColor, fillColor, dashed)
  }
}
