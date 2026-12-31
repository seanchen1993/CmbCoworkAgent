type Row = Record<string, unknown>
type Source = { name: string; terms: Row }

function record(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("统计查询聚合结构不完整")
  return value as Row
}

function termSource(value: unknown): Source {
  const definition = record(value)
  const [name] = Object.keys(definition)
  const terms = record(record(definition[name]).terms)
  if (Object.keys(definition).length !== 1 || typeof terms.field !== "string")
    throw new Error("统计查询聚合维度无效")
  return { name, terms }
}

function validValue(value: unknown, source: Source): boolean {
  return value == null
    ? source.terms.missing_bucket === true
    : typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)
}

/**
 * Collect one terms composite. The intranet gateway can drop null object properties
 * on either leg. Never forward a nullable after_key or substitute a real term for null.
 * Split only a partition that actually encounters an unsafe cursor. Each split fixes
 * one more dimension, so a seven-field query need not eagerly issue 128 searches.
 */
export async function collectDashboardCompositeBuckets(
  body: Row,
  name: string,
  execute: (body: Row) => Promise<unknown>,
  readAggregation: (raw: unknown, name: string) => Row
): Promise<Row[]> {
  const aggs = record(body.aggs)
  const agg = record(aggs[name])
  const composite = record(agg.composite)
  if (
    !Array.isArray(composite.sources) ||
    !composite.sources.length ||
    composite.after !== undefined
  )
    throw new Error("统计查询需要从聚合首页开始")
  const initial = composite.sources.map(termSource)
  const results: Row[] = []
  const defaults = Object.fromEntries(
    initial.filter((s) => s.terms.missing_bucket === true).map((s) => [s.name, null])
  )

  async function scan(sources: Source[], filters: Row[]): Promise<void> {
    const query = filters.length
      ? { bool: { filter: [...(body.query ? [body.query] : []), ...filters] } }
      : body.query
    async function request(definition: Row) {
      const raw = await execute({ ...body, query, aggs: { ...aggs, [name]: definition } })
      return readAggregation(raw, name)
    }
    if (!sources.length) {
      // All dimensions absent: one bucket with the same metric sub-aggregations.
      const bucket = await request({ filter: { match_all: {} }, aggs: agg.aggs })
      if (!Number.isSafeInteger(bucket.doc_count) || Number(bucket.doc_count) < 0)
        throw new Error("统计查询缺少空值分组计数")
      if (bucket.doc_count) results.push({ ...bucket, key: defaults })
      return
    }

    const start = results.length
    const definitions = sources.map((source) => ({ [source.name]: { terms: source.terms } }))
    const names = new Set(sources.map((s) => s.name))
    const cursors = new Set<string>()
    let after: Row | undefined
    for (;;) {
      const page = await request({
        ...agg,
        composite: { ...composite, sources: definitions, ...(after ? { after } : {}) }
      })
      if (!Array.isArray(page.buckets) || Number(page.sum_other_doc_count) > 0)
        throw new Error("统计查询聚合未完整返回，请重试")
      if (!page.buckets.length) return
      for (const value of page.buckets) {
        const bucket = record(value)
        const key = record(bucket.key)
        if (sources.some((s) => !validValue(key[s.name], s)))
          throw new Error("统计查询聚合键不完整，请重试")
        // The response leg may omit a null key even in the middle of a page.
        results.push(
          Object.keys(key).length === initial.length
            ? bucket
            : { ...bucket, key: { ...defaults, ...key } }
        )
      }
      if (page.after_key == null) {
        if (page.buckets.length >= Number(composite.size))
          throw new Error("统计查询分页游标缺失，请重试")
        return
      }

      const next = record(page.after_key)
      if (
        Object.keys(next).some((key) => !names.has(key)) ||
        sources.some((s) => !validValue(next[s.name], s))
      )
        throw new Error("统计查询分页游标不完整，请重试")
      const split = sources.find((source) => next[source.name] == null)
      if (split) {
        // Restart this branch only. Keeping any earlier pages here would double-count them.
        results.length = start
        const exists = { exists: { field: split.terms.field } }
        const terms = { ...split.terms }
        delete terms.missing_bucket
        delete terms.missing_order
        await scan(
          sources.map((s) => (s === split ? { ...s, terms } : s)),
          [...filters, exists]
        )
        await scan(
          sources.filter((s) => s !== split),
          [...filters, { bool: { must_not: [exists] } }]
        )
        return
      }
      // Cursor order can change in transit. Compare by source order, using ES's actual cursor.
      const signature = JSON.stringify(sources.map((s) => next[s.name]))
      if (cursors.has(signature)) throw new Error("统计查询分页未前进，请重试")
      cursors.add(signature)
      after = next
    }
  }

  await scan(initial, [])
  return results
}
