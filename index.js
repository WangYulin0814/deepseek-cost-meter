/**
 * Host half of the DeepSeek session cost meter.
 *
 * Registers one Session projection unit, `deepseekCost`, that folds two facts out of
 * the durable Session log:
 *
 * - the route each model request used (`request/header` / `request/context`), so the
 *   client can tell whether the Session is currently on a DeepSeek route, and
 * - the provider-reported token usage of every settled attempt (`assistant/message`,
 *   `assistant/attempt`), kept per route model and per DeepSeek price tier.
 *
 * DeepSeek prices input, cache-hit input, and output per 1,000,000 tokens, and halves
 * every rate outside peak hours (Beijing time, Monday-Friday 09:00-12:00 and
 * 14:00-18:00, excluding holidays). The tier is therefore decided from the timestamp of
 * the request that produced each attempt, and the tokens are bucketed per tier, so a
 * price-table edit in Config reprices recorded usage without repricing across tiers.
 * Only DeepSeek-attributed tokens are priced; leaving DeepSeek flips the view's
 * `deepseek` flag to false, which is what removes the client cell.
 */

/** Built-in DeepSeek rates per 1,000,000 tokens, in CNY, from the published price list. */
const BUILTIN_MODELS = {
  'deepseek-flash': {
    peak: { cacheHitInput: 0.04, cacheMissInput: 2, cacheWriteInput: 2, output: 8 },
    offPeak: { cacheHitInput: 0.02, cacheMissInput: 1, cacheWriteInput: 1, output: 4 },
  },
  'deepseek-v4-pro': {
    peak: { cacheHitInput: 0.3, cacheMissInput: 9, cacheWriteInput: 9, output: 27 },
    offPeak: { cacheHitInput: 0.15, cacheMissInput: 4.5, cacheWriteInput: 4.5, output: 13.5 },
  },
}

/** Rates for any other model, and the base every entry is merged onto: `deepseek-flash`. */
const FALLBACK_PRICES = BUILTIN_MODELS['deepseek-flash']

/** Provider ids treated as DeepSeek when the Config list is empty. */
const FALLBACK_PROVIDERS = ['deepseek-official', 'deepseek-account']

/** Peak windows in Beijing local minutes-of-day, `[fromHour, toHour)`; everything else is off-peak. */
const FALLBACK_PEAK_WINDOWS = [[9, 12], [14, 18]]

/** Beijing is UTC+8 and the published peak hours are stated in Beijing time. */
const FALLBACK_UTC_OFFSET_MINUTES = 480

/** Tokens per pricing unit. */
const PRICE_UNIT = 1_000_000

/** Rate keys carried by one tier's price entry. */
const PRICE_KEYS = ['cacheHitInput', 'cacheMissInput', 'cacheWriteInput', 'output']

/** Token bucket keys shared by the fold state and the view payload. */
const BUCKET_KEYS = ['cacheHit', 'cacheMiss', 'cacheWrite', 'output']

/** The two published price tiers. */
const TIERS = ['peak', 'offPeak']

/** Accepted by the projection registry wherever a state or view schema is required. */
const PASSTHROUGH_SCHEMA = { parse: (value) => value }

export const inject = ['sessionProjections']

/**
 * @param {unknown} value - candidate count.
 * @returns {number} a finite non-negative count.
 */
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * @param {unknown} value - candidate config node.
 * @returns {object} the node when it is an object, otherwise an empty object.
 */
function objectOf(value) {
  return value !== null && typeof value === 'object' ? value : {}
}

/**
 * @returns {{ cacheHit: number, cacheMiss: number, cacheWrite: number, output: number }} empty buckets.
 */
function emptyBuckets() {
  return { cacheHit: 0, cacheMiss: 0, cacheWrite: 0, output: 0 }
}

/**
 * @param {unknown} usage - provider usage record from a settled attempt.
 * @returns {{ cacheHit: number, cacheMiss: number, cacheWrite: number, output: number }} one attempt's buckets.
 */
function bucketsOf(usage) {
  const record = objectOf(usage)
  return {
    cacheHit: count(record.cacheReadTokens),
    cacheMiss: count(record.inputTokens),
    cacheWrite: count(record.cacheWriteTokens),
    output: count(record.outputTokens),
  }
}

/**
 * @param {object} buckets - bucket record.
 * @param {number} factor - 1 to add, -1 to subtract.
 * @returns {object} signed buckets.
 */
function scaleBuckets(buckets, factor) {
  const next = {}
  for (const key of BUCKET_KEYS) next[key] = buckets[key] * factor
  return next
}

/**
 * @param {object} left - current totals.
 * @param {object} right - signed buckets.
 * @returns {object} summed buckets, clamped at zero.
 */
function addBuckets(left, right) {
  const next = {}
  for (const key of BUCKET_KEYS) next[key] = Math.max(0, left[key] + right[key])
  return next
}

/**
 * @param {object} buckets - bucket record.
 * @returns {number} its token total.
 */
function sumBuckets(buckets) {
  return BUCKET_KEYS.reduce((total, key) => total + buckets[key], 0)
}

/**
 * @param {object} left - current buckets.
 * @param {object} right - candidate buckets.
 * @returns {boolean} whether the two records are identical.
 */
function sameBuckets(left, right) {
  return BUCKET_KEYS.every((key) => left[key] === right[key])
}

/**
 * Read the usage a settled attempt reports, preferring the durable copy and falling back
 * to the last usage chunk of the attempt's own stream.
 * @param {object} data - `assistant/message` or `assistant/attempt` payload.
 * @returns {object | undefined} provider usage, when the attempt reported any.
 */
function usageOf(data) {
  if (data === null || typeof data !== 'object') return undefined
  if (data.usage !== null && typeof data.usage === 'object') return data.usage
  const stream = data.stream
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const chunk = stream[index]
    if (chunk !== null && typeof chunk === 'object' && chunk.usage !== null && typeof chunk.usage === 'object') {
      return chunk.usage
    }
  }
  return undefined
}

/**
 * @param {unknown} provider - provider id from a request record.
 * @param {readonly string[]} providers - configured DeepSeek provider ids.
 * @returns {boolean} whether that route is DeepSeek.
 */
function isDeepSeek(provider, providers) {
  if (typeof provider !== 'string' || provider === '') return false
  if (providers.includes(provider)) return true
  return /deepseek/i.test(provider)
}

/**
 * @param {number} value - one- or two-digit number.
 * @returns {string} zero-padded to two digits.
 */
function pad(value) {
  return value < 10 ? `0${value}` : String(value)
}

/**
 * The price tier of one instant, decided in Beijing time as the published price list
 * states. Weekends and configured holidays are off-peak for the whole day.
 * @param {number} at - event timestamp in epoch milliseconds.
 * @param {{ peakWindows: readonly (readonly number[])[], utcOffsetMinutes: number, holidays: ReadonlySet<string> }} options - resolved options.
 * @returns {'peak' | 'offPeak'} the tier that applies.
 */
function tierOf(at, options) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return 'offPeak'
  const shifted = new Date(at + options.utcOffsetMinutes * 60_000)
  const weekday = shifted.getUTCDay()
  if (weekday === 0 || weekday === 6) return 'offPeak'
  const stamp = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`
  if (options.holidays.has(stamp)) return 'offPeak'
  const minuteOfDay = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
  for (const window of options.peakWindows) {
    const [from, to] = window
    if (minuteOfDay >= from * 60 && minuteOfDay < to * 60) return 'peak'
  }
  return 'offPeak'
}

/**
 * @param {object} byModel - per-model tier buckets.
 * @param {string} model - route model id, possibly empty.
 * @returns {{ peak: object, offPeak: object }} that model's buckets.
 */
function groupOf(byModel, model) {
  const entry = objectOf(byModel[model])
  return {
    peak: { ...emptyBuckets(), ...objectOf(entry.peak) },
    offPeak: { ...emptyBuckets(), ...objectOf(entry.offPeak) },
  }
}

/**
 * Normalize one tier's rates.
 * @param {unknown} entry - configured rates for one tier.
 * @param {object} fallback - base rates to start from.
 * @returns {object} complete rates per 1,000,000 tokens.
 */
function normalizeRates(entry, fallback) {
  const source = objectOf(entry)
  const resolved = { ...fallback }
  for (const key of PRICE_KEYS) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) resolved[key] = value
  }
  return resolved
}

/**
 * Normalize one model's price entry. A flat entry prices both tiers equally, which keeps
 * older configurations working.
 * @param {unknown} entry - configured entry.
 * @param {{ peak: object, offPeak: object }} fallback - base rates for this model.
 * @returns {{ peak: object, offPeak: object }} complete tier rates.
 */
function normalizeEntry(entry, fallback) {
  const source = objectOf(entry)
  if (source.peak !== undefined || source.offPeak !== undefined) {
    return {
      peak: normalizeRates(source.peak, fallback.peak),
      offPeak: normalizeRates(source.offPeak, fallback.offPeak),
    }
  }
  const flat = normalizeRates(source, fallback.peak)
  return { peak: flat, offPeak: { ...flat } }
}

/**
 * Resolve the price table for one model id.
 * @param {string} model - route model id, possibly empty.
 * @param {{ default: object, models: Record<string, object> }} prices - resolved table.
 * @returns {{ peak: object, offPeak: object }} that model's tier rates.
 */
function pricesFor(model, prices) {
  const entry = model !== '' ? prices.models[model] : undefined
  return entry !== undefined ? entry : prices.default
}

/**
 * Normalize the row's Config into the facts the fold and the view need.
 * @param {unknown} config - raw row config from the patch.
 * @returns {{ currency: string, providers: readonly string[], holidays: ReadonlySet<string>, peakWindows: readonly (readonly number[])[], utcOffsetMinutes: number, prices: { default: object, models: Record<string, object> } }} resolved options.
 */
function resolveOptions(config) {
  const raw = objectOf(config)
  const currency = typeof raw.currency === 'string' && raw.currency !== '' ? raw.currency : '¥'
  const providers = Array.isArray(raw.providers) && raw.providers.length > 0
    ? raw.providers.filter((entry) => typeof entry === 'string' && entry !== '')
    : FALLBACK_PROVIDERS
  const holidays = new Set(
    Array.isArray(raw.holidays)
      ? raw.holidays.filter((entry) => typeof entry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry))
      : [],
  )
  const peakWindows = Array.isArray(raw.peakWindows)
    ? raw.peakWindows
      .filter((entry) => Array.isArray(entry) && entry.length === 2
        && entry.every((edge) => typeof edge === 'number' && Number.isFinite(edge) && edge >= 0 && edge <= 24))
      .map((entry) => [Math.min(entry[0], entry[1]), Math.max(entry[0], entry[1])])
    : []
  const utcOffsetMinutes = typeof raw.utcOffsetMinutes === 'number' && Number.isFinite(raw.utcOffsetMinutes)
    ? raw.utcOffsetMinutes
    : FALLBACK_UTC_OFFSET_MINUTES

  const models = {}
  for (const [id, builtin] of Object.entries(BUILTIN_MODELS)) {
    models[id] = { peak: { ...builtin.peak }, offPeak: { ...builtin.offPeak } }
  }
  const rawPrices = objectOf(raw.prices)
  const configuredModels = objectOf(rawPrices.models)
  for (const [id, entry] of Object.entries(configuredModels)) {
    const base = models[id] ?? { peak: { ...FALLBACK_PRICES.peak }, offPeak: { ...FALLBACK_PRICES.offPeak } }
    models[id] = normalizeEntry(entry, base)
  }
  const defaultEntry = rawPrices.default === undefined
    ? { peak: { ...FALLBACK_PRICES.peak }, offPeak: { ...FALLBACK_PRICES.offPeak } }
    : normalizeEntry(rawPrices.default, FALLBACK_PRICES)

  return {
    currency,
    providers: [...providers],
    holidays,
    peakWindows: peakWindows.length > 0 ? peakWindows : FALLBACK_PEAK_WINDOWS,
    utcOffsetMinutes,
    prices: { default: defaultEntry, models },
  }
}

/**
 * Fold one committed Session event into the cost state.
 * @param {object} state - state covering every earlier event.
 * @param {object} event - next committed event.
 * @param {{ providers: readonly string[], peakWindows: readonly (readonly number[])[], utcOffsetMinutes: number, holidays: ReadonlySet<string> }} options - resolved options.
 * @returns {object} the next state, or the same reference when the event is not ours.
 */
function fold(state, event, options) {
  const type = event === null || typeof event !== 'object' ? undefined : event.type
  const data = event !== null && typeof event === 'object' ? event.data : undefined
  const at = event !== null && typeof event === 'object' ? event.time : undefined

  if (type === 'request/header') {
    const header = objectOf(data).header
    const requestConfig = objectOf(objectOf(header).config)
    if (Object.keys(requestConfig).length === 0) return state
    const provider = typeof requestConfig.provider === 'string' ? requestConfig.provider : state.provider
    const model = typeof requestConfig.model === 'string' ? requestConfig.model : state.model
    const routeAt = typeof at === 'number' ? at : state.routeAt
    if (provider === state.provider && model === state.model && routeAt === state.routeAt) return state
    return { ...state, provider, model, routeAt }
  }

  if (type === 'request/context') {
    const record = objectOf(data)
    const provider = typeof record.provider === 'string' ? record.provider : state.provider
    const model = typeof record.model === 'string' ? record.model : state.model
    const routeAt = typeof at === 'number' ? at : state.routeAt
    if (provider === state.provider && model === state.model && routeAt === state.routeAt) return state
    return { ...state, provider, model, routeAt }
  }

  if (type === 'llm/retry-started') {
    // A retry starts a new billed attempt: the previous attempt keeps its usage, so the
    // replacement slot only stops applying to later settlements.
    if (state.last === null) return state
    const record = objectOf(data)
    if (state.last.turn !== record.turn || state.last.step !== record.step) return state
    return { ...state, last: null }
  }

  if (type !== 'assistant/message' && type !== 'assistant/attempt') return state

  const usage = usageOf(data)
  if (usage === undefined) return state
  const record = objectOf(data)
  const buckets = bucketsOf(usage)
  const turn = record.turn
  const step = record.step
  const deepseek = isDeepSeek(state.provider, options.providers)
  const model = typeof state.model === 'string' ? state.model : ''
  const tier = tierOf(typeof state.routeAt === 'number' ? state.routeAt : at, options)
  const previous = state.last !== null && state.last.turn === turn && state.last.step === step
    ? state.last
    : null
  if (previous !== null
    && previous.deepseek === deepseek
    && previous.model === model
    && previous.tier === tier
    && sameBuckets(previous.buckets, buckets)) {
    return state
  }

  const byModel = { ...state.byModel }
  let otherTotals = state.otherTotals
  if (previous !== null) {
    if (previous.deepseek) {
      const group = groupOf(byModel, previous.model)
      byModel[previous.model] = {
        ...group,
        [previous.tier]: addBuckets(group[previous.tier], scaleBuckets(previous.buckets, -1)),
      }
    } else {
      otherTotals = addBuckets(otherTotals, scaleBuckets(previous.buckets, -1))
    }
  }
  if (deepseek) {
    const group = groupOf(byModel, model)
    byModel[model] = { ...group, [tier]: addBuckets(group[tier], buckets) }
  } else {
    otherTotals = addBuckets(otherTotals, buckets)
  }

  return { ...state, byModel, otherTotals, last: { turn, step, deepseek, model, tier, buckets } }
}

/**
 * Project one state into the wire value the Client reads.
 * @param {object} state - fold state.
 * @param {{ currency: string, providers: readonly string[], prices: object }} options - resolved options.
 * @returns {object} whole client value.
 */
function viewOf(state, options) {
  const tokens = emptyBuckets()
  const tierTokens = { peak: 0, offPeak: 0 }
  const models = []
  let cost = 0
  for (const model of Object.keys(state.byModel)) {
    const group = groupOf(state.byModel, model)
    const prices = pricesFor(model, options.prices)
    for (const tier of TIERS) {
      const buckets = group[tier]
      const rates = prices[tier]
      cost += (
        buckets.cacheHit * rates.cacheHitInput
        + buckets.cacheMiss * rates.cacheMissInput
        + buckets.cacheWrite * rates.cacheWriteInput
        + buckets.output * rates.output
      ) / PRICE_UNIT
      for (const key of BUCKET_KEYS) tokens[key] += buckets[key]
      tierTokens[tier] += sumBuckets(buckets)
    }
    if (sumBuckets(group.peak) + sumBuckets(group.offPeak) > 0) models.push(model)
  }
  return {
    version: 2,
    provider: state.provider,
    model: state.model,
    models,
    deepseek: isDeepSeek(state.provider, options.providers),
    currency: options.currency,
    cost: Math.round(cost * 1_000_000) / 1_000_000,
    tokens: {
      ...tokens,
      total: sumBuckets(tokens),
      peak: tierTokens.peak,
      offPeak: tierTokens.offPeak,
    },
    otherRouteTokens: sumBuckets(state.otherTotals),
  }
}

/** Pure helpers, exported so the fold and pricing can be exercised without a Host. */
export const internals = { tierOf, resolveOptions, fold, viewOf, bucketsOf, pricesFor }

/**
 * Install the `deepseekCost` projection unit.
 * @param {object} ctx - Host plugin context.
 * @param {unknown} config - this row's config.
 */
export function apply(ctx, config) {
  const options = resolveOptions(config)
  /** One wire value per fold state, so an unchanged state keeps its published reference. */
  const views = new WeakMap()

  const registration = ctx.sessionProjections.register({
    key: 'deepseekCost',
    stateVersion: 3,
    stateSchema: PASSTHROUGH_SCHEMA,
    init: () => ({
      provider: null,
      model: null,
      routeAt: null,
      byModel: {},
      otherTotals: emptyBuckets(),
      last: null,
    }),
    apply: (state, event) => fold(state, event, options),
    wire: {
      viewSchema: PASSTHROUGH_SCHEMA,
      view: (state) => {
        const cached = views.get(state)
        if (cached !== undefined) return cached
        const value = viewOf(state, options)
        views.set(state, value)
        return value
      },
    },
  })

  Promise.resolve(registration).catch((error) => {
    ctx.logger?.warn?.('[deepseek-cost-meter] could not register the deepseekCost projection:', error)
  })
}
