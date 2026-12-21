const test = require("node:test")
const assert = require("node:assert/strict")
const Procs = require("../Processes.js")

// Fields 3..52 of /proc/<pid>/stat after "pid (comm) ". Only the ones the
// parser reads matter: flags (9), utime (14), stime (15), starttime (22),
// rss (24).
function statLine(pid, comm, { flags = 4194560, utime = 0, stime = 0, start = 1000, rss = 0 } = {}) {
  const fields = new Array(50).fill("0")
  fields[0] = "S"
  fields[6] = String(flags)
  fields[11] = String(utime)
  fields[12] = String(stime)
  fields[19] = String(start)
  fields[21] = String(rss)
  return pid + " (" + comm + ") " + fields.join(" ")
}

test("stat lines keep names with spaces and parentheses intact", () => {
  const parsed = Procs.parseStatLine(statLine(42, "Web Content (x) )", { utime: 7, stime: 3, rss: 5 }))
  assert.equal(parsed.pid, 42)
  assert.equal(parsed.name, "Web Content (x) )")
  assert.equal(parsed.ticks, 10)
  assert.equal(parsed.rssPages, 5)
  assert.equal(parsed.kernel, false)
})

test("kernel threads are flagged from PF_KTHREAD", () => {
  const parsed = Procs.parseStatLine(statLine(2, "kthreadd", { flags: 0x00208040 }))
  assert.equal(parsed.kernel, true)
})

test("malformed stat lines are rejected", () => {
  assert.equal(Procs.parseStatLine(""), null)
  assert.equal(Procs.parseStatLine("abc (x) S 1"), null)
  assert.equal(Procs.parseStatLine("12 (short) S 1 2 3"), null)
})

test("names are stripped of control characters and capped", () => {
  assert.equal(Procs.sanitizeName("evil\u001b[31m\nname"), "evil[31mname")
  assert.equal(Procs.sanitizeName("x".repeat(500)).length, Procs.NAME_LIMIT)
  // Markup is left as text; the page renders it with Text.PlainText.
  assert.equal(Procs.sanitizeName("<img src=x>"), "<img src=x>")
})

test("cpu share is per thread since the previous scan, like top", () => {
  const first = Procs.parseProcessTable(statLine(10, "busy", { utime: 100 }) + "\n" + statLine(11, "idle", { utime: 50 }), null, 1000, 100, 4096)
  assert.equal(first.measured, false)
  assert.equal(first.rows[0].cpu, -1)

  // Two seconds later: busy burned 200 ticks (2 s of one thread), idle none.
  const second = Procs.parseProcessTable(statLine(10, "busy", { utime: 300, rss: 3 }) + "\n" + statLine(11, "idle", { utime: 50 }), first.snapshot, 3000, 100, 4096)
  assert.equal(second.measured, true)
  assert.equal(second.rows[0].cpu, 100)
  assert.equal(second.rows[0].rss, 3 * 4096)
  assert.equal(second.rows[1].cpu, 0)
})

test("a recycled pid does not inherit the old process's ticks", () => {
  const first = Procs.parseProcessTable(statLine(10, "old", { utime: 5000, start: 100 }), null, 1000, 100, 4096)
  const second = Procs.parseProcessTable(statLine(10, "new", { utime: 10, start: 900 }), first.snapshot, 2000, 100, 4096)
  assert.equal(second.rows[0].cpu, -1)
})

test("a stale snapshot is not compared against", () => {
  const first = Procs.parseProcessTable(statLine(10, "a", { utime: 0 }), null, 1000, 100, 4096)
  const later = Procs.parseProcessTable(statLine(10, "a", { utime: 100 }), first.snapshot, 61000, 100, 4096)
  assert.equal(later.measured, false)
})

test("drm byte values understand the kernel's units", () => {
  assert.equal(Procs.parseDrmBytes("12 KiB"), 12 * 1024)
  assert.equal(Procs.parseDrmBytes("2 MiB"), 2 * 1024 * 1024)
  assert.equal(Procs.parseDrmBytes("0"), 0)
  assert.equal(Procs.parseDrmBytes("lots"), -1)
})

const fdinfoA = [
  "/proc/300/fdinfo/20:drm-pdev:\t0000:07:00.0",
  "/proc/300/fdinfo/20:drm-client-id:\t6",
  "/proc/300/fdinfo/20:drm-engine-gfx:\t1000000000 ns",
  "/proc/300/fdinfo/20:drm-engine-dec:\t0 ns",
  "/proc/300/fdinfo/20:drm-resident-vram:\t256 MiB",
  // The same client through a second fd: counted once.
  "/proc/300/fdinfo/21:drm-pdev:\t0000:07:00.0",
  "/proc/300/fdinfo/21:drm-client-id:\t6",
  "/proc/300/fdinfo/21:drm-engine-gfx:\t1000000000 ns",
  "/proc/300/fdinfo/21:drm-resident-vram:\t256 MiB",
  "/proc/400/fdinfo/5:drm-pdev:\t0000:07:00.0",
  "/proc/400/fdinfo/5:drm-client-id:\t9",
  "/proc/400/fdinfo/5:drm-engine-gfx:\t0 ns",
  "/proc/400/fdinfo/5:drm-engine-dec:\t0 ns",
  "/proc/400/fdinfo/5:drm-engine-capacity-gfx:\t2",
  "/proc/400/fdinfo/5:drm-memory-vram:\t1024 KiB"
].join("\n")

test("drm clients are deduplicated per pdev and client id", () => {
  const clients = Procs.parseDrmClients(fdinfoA)
  assert.deepEqual(Object.keys(clients).sort(), ["0000:07:00.0|6", "0000:07:00.0|9"])
  assert.equal(clients["0000:07:00.0|6"].regions.vram, 256 * 1024 * 1024)
  // Older kernels' drm-memory-vram stands in for resident.
  assert.equal(clients["0000:07:00.0|9"].regions.vram, 1024 * 1024)
  // The capacity line is an engine count, not busy time.
  assert.equal(clients["0000:07:00.0|9"].engines["capacity-gfx"], undefined)
})

test("gpu share takes each client's busiest engine", () => {
  const first = Procs.summarizeGpu(Procs.parseDrmClients(fdinfoA), null, 1000)
  assert.equal(first.measured, false)
  assert.equal(first.byPid[300].gpu, -1)
  assert.equal(first.byPid[300].vram, 256 * 1024 * 1024)

  // One second later: pid 300 spent 0.5 s on gfx; pid 400 0.25 s decoding.
  const next = fdinfoA
    .replace(/fdinfo\/20:drm-engine-gfx:\t1000000000/, "fdinfo/20:drm-engine-gfx:\t1500000000")
    .replace(/fdinfo\/21:drm-engine-gfx:\t1000000000/, "fdinfo/21:drm-engine-gfx:\t1500000000")
    .replace(/fdinfo\/5:drm-engine-dec:\t0 ns/, "fdinfo/5:drm-engine-dec:\t250000000 ns")
  const second = Procs.summarizeGpu(Procs.parseDrmClients(next), first.snapshot, 2000)
  assert.equal(second.measured, true)
  assert.equal(second.byPid[300].gpu, 50)
  assert.equal(second.byPid[300].engine, "gfx")
  assert.equal(second.byPid[400].gpu, 25)
  assert.equal(second.byPid[400].engine, "dec")
})

const fdinfoRegions = [
  // amdgpu APU: resident wins over total, control regions are not memory.
  "/proc/500/fdinfo/7:drm-pdev:\t0000:07:00.0",
  "/proc/500/fdinfo/7:drm-client-id:\t11",
  "/proc/500/fdinfo/7:drm-total-vram:\t900 MiB",
  "/proc/500/fdinfo/7:drm-resident-vram:\t100 MiB",
  "/proc/500/fdinfo/7:drm-resident-gtt:\t50 MiB",
  "/proc/500/fdinfo/7:drm-resident-cpu:\t0",
  "/proc/500/fdinfo/7:drm-resident-doorbell:\t8 KiB",
  // A second card, as on a hybrid laptop.
  "/proc/500/fdinfo/8:drm-pdev:\t0000:03:00.0",
  "/proc/500/fdinfo/8:drm-client-id:\t2",
  "/proc/500/fdinfo/8:drm-resident-vram:\t1 GiB",
  // An Apple Silicon client: one region, named by the driver.
  "/proc/600/fdinfo/4:drm-pdev:\t206400000.gpu",
  "/proc/600/fdinfo/4:drm-client-id:\t3",
  "/proc/600/fdinfo/4:drm-total-memory:\t64 MiB",
  // A client that reports no memory at all.
  "/proc/700/fdinfo/4:drm-pdev:\t206400000.gpu",
  "/proc/700/fdinfo/4:drm-client-id:\t4",
  "/proc/700/fdinfo/4:drm-engine-render:\t5 ns"
].join("\n")

test("client memory adds up the regions a card's model counts", () => {
  const MiB = 1024 * 1024
  const clients = Procs.parseDrmClients(fdinfoRegions)
  const apu = clients["0000:07:00.0|11"]
  assert.equal(Procs.clientMemory(apu, ["vram"]), 100 * MiB)
  assert.equal(Procs.clientMemory(apu, ["vram", "gtt"]), 150 * MiB)
  assert.equal(Procs.clientMemory(apu, null), 150 * MiB)
  assert.equal(Procs.clientMemory(clients["206400000.gpu|3"], null), 64 * MiB)
  assert.equal(Procs.clientMemory(clients["206400000.gpu|4"], null), -1)
  assert.equal(Procs.clientMemory(clients["206400000.gpu|3"], ["vram"]), -1)
})

test("device totals keep to one card and tell no data from zero", () => {
  const MiB = 1024 * 1024
  const clients = Procs.parseDrmClients(fdinfoRegions)
  const asahi = Procs.clientsForDevice(clients, "206400000.gpu")
  assert.deepEqual(Object.keys(asahi).sort(), ["206400000.gpu|3", "206400000.gpu|4"])
  assert.equal(Procs.totalClientMemory(asahi, null), 64 * MiB)
  assert.equal(Procs.totalClientMemory(Procs.clientsForDevice(clients, "0000:03:00.0"), ["vram"]), 1024 * MiB)
  assert.equal(Object.keys(Procs.clientsForDevice(clients, "")).length, 4)
  assert.equal(Procs.totalClientMemory(Procs.clientsForDevice(clients, "nothing"), null), -1)
  // Per-pid summaries count the regions asked for.
  const summary = Procs.summarizeGpu(Procs.clientsForDevice(clients, "0000:07:00.0"), null, 1000, ["vram", "gtt"])
  assert.equal(summary.byPid[500].vram, 150 * MiB)
})

test("gpu scan output splits into stat and fdinfo halves", () => {
  const parts = Procs.splitGpuScan("1 (a) S\n2 (b) S\n#fdinfo\n/proc/1/fdinfo/3:drm-client-id:\t1\n")
  assert.equal(parts.stat, "1 (a) S\n2 (b) S")
  assert.equal(parts.fdinfo, "/proc/1/fdinfo/3:drm-client-id:\t1\n")
  assert.equal(Procs.splitGpuScan("#fdinfo\nx").fdinfo, "x")
  assert.equal(Procs.splitGpuScan("only stat").fdinfo, "")
})

test("top rows drop empty readings and break ties on pid", () => {
  const rows = [
    { pid: 3, cpu: 5 },
    { pid: 1, cpu: 5 },
    { pid: 2, cpu: 0 },
    { pid: 4, cpu: -1 },
    { pid: 5, cpu: 50 }
  ]
  assert.deepEqual(Procs.topRows(rows, "cpu", 10).map((row) => row.pid), [5, 1, 3])
  assert.deepEqual(Procs.topRows(rows, "cpu", 1).map((row) => row.pid), [5])
})

test("scan scripts are fixed strings with nothing interpolated", () => {
  assert.doesNotMatch(Procs.STAT_SCAN_SCRIPT, /\$/)
  assert.doesNotMatch(Procs.GPU_SCAN_SCRIPT, /\$/)
  assert.doesNotMatch(Procs.FDINFO_SCAN_SCRIPT, /\$/)
})
