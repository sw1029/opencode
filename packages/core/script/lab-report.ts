// bun script/lab-report.ts <events.jsonl> [candidate.jsonl]
// One completed run per file. Pair matching and task quality are evaluated by the caller.
type Row = Record<string, unknown> & {
  input?: { system?: { estimatedTokens: number } } | null
  usage?: Record<string, number | null> | null
  cost?: { usd: number; source: string } | number | null
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } | null
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n)

// A partial sum is not a total. Keep missing measurements distinct from a reported zero.
function sum(values: unknown[]) {
  return values.length && values.every(finite) ? values.reduce((a, b) => a + b, 0) : null
}

function median(values: unknown[]) {
  const sorted = values.filter(finite).sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length ? (sorted[mid] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2 : null
}

function counts(rows: Row[], key: "status" | "event" | "operation" | "implementation" | "source") {
  // Older traces have no implementation or operation. Only count recorded labels.
  const labels = rows.flatMap((row) => {
    const label = row[key]
    return typeof label === "string" && label.length ? [label] : []
  })
  return Object.fromEntries(
    Array.from(
      Map.groupBy(labels, (label) => label),
      ([name, group]) => [name, group.length],
    ),
  )
}

function usage(rows: Row[]) {
  // AI.Usage input includes cache reads/writes, output includes reasoning.
  const metric = (key: string) => sum(rows.map((row) => row.usage?.[key]))
  const input = metric("input")
  const output = metric("output")
  const read = metric("read")
  const measured = rows.flatMap(({ usage }) =>
    finite(usage?.input) && finite(usage?.output) ? [usage.input + usage.output] : [],
  )
  return {
    requests: rows.length,
    reported: measured.length,
    reportedSubtotal: sum(measured),
    input,
    output,
    total: input === null || output === null ? null : input + output,
    read,
    cacheReadRatio: input && read !== null ? read / input : null,
    uncachedInput: input !== null && read !== null ? input - read : null,
    write: metric("write"),
    fresh: metric("fresh"),
    reasoning: metric("reasoning"),
    systemEstimate: sum(rows.map((row) => row.input?.system?.estimatedTokens)),
    usd: sum(rows.map((r) => (typeof r.cost === "object" ? r.cost?.usd : null))),
    estimatedCosts: rows.filter((r) => r.cost && typeof r.cost === "object" && r.cost.source !== "provider").length,
  }
}

async function report(path: string) {
  const lines = (await Bun.file(path).text()).split(/\r?\n/).filter((line) => line.trim())
  const rows: Row[] = lines.map((line) => JSON.parse(line))
  if (
    !rows.length ||
    rows.some((r) => r?.version !== 1 || !["request", "policy", "compaction"].includes(String(r.type)))
  )
    throw new Error(`Empty or unsupported lab trace: ${path}`)
  const first = rows[0]
  if (rows.some((r) => r.slot !== first.slot || r.base !== first.base || r.runID !== first.runID))
    throw new Error(`Mixed runs in ${path}`)
  const requests = rows.filter((r) => r.type === "request")
  const ids = new Set(requests.map((r) => r.requestID))
  if (ids.size !== requests.length || ids.has(undefined)) throw new Error(`Duplicate or missing request ID in ${path}`)
  const byKind = (kind: string) => requests.filter((r) => r.kind === kind)
  const primary = byKind("primary")
  const summaries = byKind("compaction")
  const events = rows.filter((r) => r.type === "compaction")
  const matching = (event: string) => events.filter((r) => r.event === event)
  const foreground = new Map(
    matching("started")
      .filter((r) => !r.background)
      .map((r) => [r.compactionID, r.atMs]),
  )
  const blocking = events.flatMap((r) => {
    const start = foreground.get(r.compactionID)
    if (!finite(start) || !finite(r.atMs) || !["completed", "interrupted", "failed"].includes(String(r.event)))
      return []
    return [r.atMs - start]
  })
  const adopted = new Set(matching("adopted").map((r) => r.compactionID))
  const unused = (r: Row) => r.background === true && !adopted.has(r.compactionID)
  const hooks = matching("hook")
  const hookTokens = hooks.map((r) => {
    const t = r.tokens
    return t && sum([t.input, t.output, t.reasoning, t.cache.read, t.cache.write])
  })
  function policy(kind: string) {
    const seen = rows.filter((r) => r.type === "policy" && r.kind === kind)
    return {
      observed: seen.length,
      enabled: seen.length ? seen.filter((r) => r.enabled === true).length : null,
      operations: counts(seen, "operation"),
      implementations: counts(seen, "implementation"),
      sources: counts(seen, "source"),
    }
  }
  return {
    path,
    slot: first.slot,
    runID: first.runID,
    base: first.base,
    provider: usage(requests),
    byKind: {
      primary: usage(primary),
      compaction: usage(summaries),
      title: usage(byKind("title")),
      generate: usage(byKind("generate")),
    },
    statuses: counts(requests, "status"),
    prompt: policy("primary"),
    medianFirstOutputMs: median(primary.map((r) => r.firstOutputMs)),
    medianFirstTextMs: median(primary.map((r) => r.firstTextMs)),
    toolCalls: sum(primary.map((r) => r.calls)),
    invalidInputs: sum(primary.map((r) => r.invalid)),
    primaryRetries: primary.filter((r) => finite(r.retry) && r.retry > 0).length,
    compaction: {
      policy: policy("compaction"),
      events: counts(events, "event"),
      backgroundStarts: matching("started").filter((r) => r.background).length,
      foregroundStarts: foreground.size,
      foregroundMs: blocking.length === foreground.size ? sum(blocking) : null,
      waitMs: matching("waited").reduce((n, r) => n + (finite(r.waitMs) ? r.waitMs : 0), 0),
      nudges: summaries.filter((r) => r.nudge).length,
      unusedBackground: usage(summaries.filter(unused)),
      hooks: {
        count: hooks.length,
        tokens: sum(hookTokens),
        unusedTokens: sum(hookTokens.filter((_, i) => unused(hooks[i]))),
      },
    },
  }
}

const paths = Bun.argv.slice(2)
if (paths.length < 1 || paths.length > 2) throw new Error("Expected one or two events.jsonl paths")
const runs = await Promise.all(paths.map(report))
function compare(key: "input" | "output" | "total") {
  const a = runs[0].provider[key]
  const b = runs[1].provider[key]
  if (a === null || b === null) return null
  return { delta: b - a, reduction: a > 0 ? 1 - b / a : null }
}
const comparison =
  runs.length === 2 ? { input: compare("input"), output: compare("output"), total: compare("total") } : undefined
console.log(JSON.stringify({ runs, comparison }, null, 2))
