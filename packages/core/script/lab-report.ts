// bun script/lab-report.ts <events.jsonl> [candidate.jsonl]
// One completed run per file. Pair matching and task quality are evaluated by the caller.
type Row = Record<string, unknown> & {
  input?: { system?: { estimatedTokens: number }; systemParts?: unknown[] } | null
  usage?: Record<string, number | null> | null
  http?: { bodyHash: string | null }[]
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

function counts(rows: Row[], key: "status" | "finish" | "event" | "operation" | "implementation" | "source") {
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

function invalid(usage: Row["usage"]) {
  if (!usage) return false
  if (Object.values(usage).some((n) => n !== null && (!Number.isSafeInteger(n) || n < 0))) return true
  if (finite(usage.input)) {
    const parts = [usage.fresh, usage.read, usage.write]
    const known = parts.filter(finite).reduce((a, b) => a + b, 0)
    if (known > usage.input || (parts.every(finite) && known !== usage.input)) return true
  }
  if (finite(usage.output) && (usage.reasoning ?? 0) > usage.output) return true
  return (
    finite(usage.total) && finite(usage.input) && finite(usage.output) && usage.input + usage.output !== usage.total
  )
}

function usage(rows: Row[]) {
  // AI.Usage input includes cache reads/writes, output includes reasoning.
  const values = rows.map((row) => (invalid(row.usage) ? undefined : (row.usage ?? null)))
  const metric = (key: string) => sum(values.map((value) => value?.[key]))
  const input = metric("input")
  const output = metric("output")
  const read = metric("read")
  const measured = values.map((usage) =>
    finite(usage?.input) && finite(usage?.output) ? usage.input + usage.output : undefined,
  )
  const reported = measured.filter(finite)
  const invalidUsage = values.filter((value) => value === undefined).length
  const costs = rows.map((row, i) => {
    if (!row.cost || typeof row.cost !== "object") return
    // A provider can report a charge even when token counts are missing. Catalog estimates require both totals.
    if (row.cost.source === "provider" || measured[i] !== undefined) return row.cost
  })
  return {
    requests: rows.length,
    reported: reported.length,
    invalidUsage,
    missingUsage: rows.length - reported.length - invalidUsage,
    reportedSubtotal: sum(reported),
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
    usd: sum(costs.map((cost) => cost?.usd)),
    estimatedCosts: costs.filter((cost) => cost && cost.source !== "provider").length,
  }
}

export async function readTrace(path: string) {
  const lines = (await Bun.file(path).text()).split(/\r?\n/).filter((line) => line.trim())
  const rows: Row[] = lines.map((line) => JSON.parse(line))
  if (
    !rows.length ||
    rows.some(
      (r) => r?.version !== 1 || !["request-start", "request", "tool", "policy", "compaction"].includes(String(r.type)),
    )
  )
    throw new Error(`Empty or unsupported lab trace: ${path}`)
  const first = rows[0]
  if (rows.some((r) => r.slot !== first.slot || r.base !== first.base || r.runID !== first.runID))
    throw new Error(`Mixed runs in ${path}`)
  const requests = rows.filter((r) => r.type === "request")
  const started = rows.filter((r) => r.type === "request-start")
  const starts = new Map(started.map((r) => [r.requestID, r]))
  const ids = new Set(requests.map((r) => r.requestID))
  if (ids.size !== requests.length || starts.size !== started.length || requests.some((r) => !r.requestID))
    throw new Error(`Duplicate or missing request ID in ${path}`)
  // Older traces predate both the start row and the per-attempt HTTP measurements.
  const paired = started.length > 0 || requests.some((r) => r.http !== undefined)
  if (
    paired &&
    (starts.size !== ids.size ||
      requests.some((r) => {
        const start = starts.get(r.requestID)
        return !start || start.sessionID !== r.sessionID || start.kind !== r.kind
      }))
  )
    throw new Error(`Unmatched request start or end in ${path}`)
  const firstRequest = requests[0]
  const sessions = new Set(rows.map((r) => r.sessionID).filter((id) => id !== undefined))
  if (
    sessions.size > 1 ||
    requests.some(
      (r) =>
        r.sessionID !== firstRequest.sessionID ||
        r.provider !== firstRequest.provider ||
        r.model !== firstRequest.model,
    )
  )
    throw new Error(`Mixed sessions or models in ${path}`)
  return { rows, requests, paired }
}

export async function report(path: string) {
  const { rows, requests, paired } = await readTrace(path)
  const first = rows[0]
  const firstRequest = requests[0]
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
    model: firstRequest?.model,
    modelProvider: firstRequest?.provider,
    paired,
    httpSends: sum(requests.map((r) => r.http?.length)),
    provider: usage(requests),
    byKind: {
      primary: usage(primary),
      compaction: usage(summaries),
      title: usage(byKind("title")),
      generate: usage(byKind("generate")),
    },
    statuses: counts(requests, "status"),
    finishes: counts(requests, "finish"),
    prompt: policy("primary"),
    medianFirstOutputMs: median(primary.map((r) => r.firstOutputMs)),
    medianFirstTextMs: median(primary.map((r) => r.firstTextMs)),
    toolCalls: sum(primary.map((r) => r.calls)),
    toolOutcomes: counts(
      rows.filter((r) => r.type === "tool"),
      "status",
    ),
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
        usd: sum(hooks.map((r) => r.cost)),
        unusedUsd: sum(hooks.filter(unused).map((r) => r.cost)),
        unusedTokens: sum(hookTokens.filter((_, i) => unused(hooks[i]))),
      },
    },
  }
}

if (import.meta.main) {
  const paths = Bun.argv.slice(2)
  if (paths.length < 1 || paths.length > 2) throw new Error("Expected one or two events.jsonl paths")
  const runs = await Promise.all(paths.map(report))
  if (runs.some((r) => r.model !== runs[0].model || r.modelProvider !== runs[0].modelProvider))
    throw new Error("Cannot compare different lab models")
  function compare(key: "input" | "output" | "total") {
    const a = runs[0].provider[key]
    const b = runs[1].provider[key]
    if (a === null || b === null) return null
    return { delta: b - a, reduction: a > 0 ? 1 - b / a : null }
  }
  const comparison =
    runs.length === 2 ? { input: compare("input"), output: compare("output"), total: compare("total") } : undefined
  console.log(JSON.stringify({ runs, comparison }, null, 2))
}
