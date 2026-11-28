/**
 * Client half of the DeepSeek session cost meter.
 *
 * Renders one cell immediately after the shipped token meter in the composer dock row.
 * The cell reads the Host `deepseekCost` projection of the current Session and draws
 * nothing at all unless that Session is currently on a DeepSeek route and has already
 * settled DeepSeek usage — so switching the Session to another model removes the cell
 * at once, through the `modelSelection` projection.
 */

window.__ModuleLoader__.load({
  id: '@local/deepseek-cost-meter',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const SLOT = 'conversation.composer.dock'
    const LOCALE_NS = 'deepseek-cost-meter'
    const PROJECTION_KEY = 'deepseekCost'
    const SELECTION_KEY = 'modelSelection'

    /** Fallback strings, used only where the locale service cannot answer. */
    const TEXT = {
      zh: {
        title: '本会话 DeepSeek 消耗（估算）',
        input: '输入',
        hit: '缓存命中',
        write: '缓存写入',
        output: '输出',
        model: '按当前模型单价估算',
        other: '其他模型用量未计入',
        unknownModel: '按默认单价估算',
        peak: '高峰',
        offPeak: '空闲',
      },
      en: {
        title: 'DeepSeek spend in this session (estimated)',
        input: 'input',
        hit: 'cache hit',
        write: 'cache write',
        output: 'output',
        model: 'Priced for the current model',
        other: 'usage on other models is not counted',
        unknownModel: 'Priced with the default unit prices',
        peak: 'peak',
        offPeak: 'off-peak',
      },
    }

    const CSS = `
.dcm-cost{display:inline-flex;flex:0 0 auto;align-items:center;gap:5px;white-space:nowrap;
  font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;
  color:var(--dsw-alias-label-secondary);user-select:text}
.dcm-cost__amount{letter-spacing:.01em}
`

    /**
     * @param {number} value - non-negative count.
     * @returns {string} the count with thousands separators.
     */
    function group(value) {
      const digits = String(Math.round(value))
      let out = ''
      for (let index = 0; index < digits.length; index += 1) {
        if (index > 0 && (digits.length - index) % 3 === 0) out += ','
        out += digits[index]
      }
      return out
    }

    /**
     * @param {string} text - a fixed-decimal rendering.
     * @returns {string} the same rendering without insignificant trailing zeros, but
     *   always with at least two decimals so adjacent values stay aligned.
     */
    function trimZeros(text) {
      if (!text.includes('.')) return text
      let trimmed = text
      while (trimmed.endsWith('0') && (trimmed.split('.')[1] ?? '').length > 2) {
        trimmed = trimmed.slice(0, -1)
      }
      return trimmed
    }

    /**
     * @param {number} cost - estimated spend in the configured currency.
     * @param {string} currency - currency symbol or prefix.
     * @returns {string} a precision-aware amount that never rounds a nonzero spend to zero.
     */
    function formatAmount(cost, currency) {
      if (!(cost > 0)) return `${currency}0`
      if (cost < 0.0001) return `<${currency}0.0001`
      if (cost < 1) return `${currency}${trimZeros(cost.toFixed(4))}`
      if (cost < 100) return `${currency}${trimZeros(cost.toFixed(2))}`
      return `${currency}${Math.round(cost)}`
    }

    /**
     * @param {string} localeId - active locale id such as `zh-CN`.
     * @returns {object} the matching fallback string table.
     */
    function tableFor(localeId) {
      return /^zh/i.test(localeId) ? TEXT.zh : TEXT.en
    }

    /**
     * Best-effort reading of the active locale id: the locale service first, then the
     * document, then the browser.
     * @param {object | undefined} locale - the Client locale service, when reachable.
     * @returns {string} the active locale id.
     */
    function readLocaleId(locale) {
      if (locale !== undefined) {
        try {
          const snapshot = locale.getLocale()
          if (typeof snapshot === 'string') return snapshot
          if (snapshot !== null && typeof snapshot === 'object') {
            for (const key of ['id', 'locale', 'current', 'preferred', 'language']) {
              const value = snapshot[key]
              if (typeof value === 'string') return value
              if (value !== null && typeof value === 'object' && typeof value.id === 'string') return value.id
            }
          }
        } catch {
          // Fall through to the document and browser hints.
        }
      }
      if (typeof document !== 'undefined' && typeof document.documentElement?.lang === 'string') {
        if (document.documentElement.lang !== '') return document.documentElement.lang
      }
      if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') return navigator.language
      return ''
    }

    /**
     * @param {object | undefined} locale - the Client locale service, when reachable.
     * @returns {string} the active locale id, re-rendered on locale changes.
     */
    function useLocaleId(locale) {
      const [id, setId] = React.useState(() => readLocaleId(locale))
      React.useEffect(() => {
        if (locale === undefined || typeof locale.subscribe !== 'function') return undefined
        const sync = () => { setId(readLocaleId(locale)) }
        sync()
        let dispose
        try {
          dispose = locale.subscribe(sync)
        } catch {
          return undefined
        }
        return () => {
          try {
            if (typeof dispose === 'function') dispose()
          } catch {
            // Locale teardown must not break unmounting.
          }
        }
      }, [locale])
      return id
    }

    /**
     * Resolve the locale service's own translator for this namespace, when available.
     * @param {object | undefined} locale - the Client locale service, when reachable.
     * @returns {(key: string, fallback: string) => string} a translator that never throws.
     */
    function makeTranslate(locale) {
      if (locale === undefined || typeof locale.bind !== 'function') {
        return (_key, fallback) => fallback
      }
      let bound
      try {
        bound = locale.bind(LOCALE_NS)
      } catch {
        return (_key, fallback) => fallback
      }
      if (typeof bound !== 'function') return (_key, fallback) => fallback
      return (key, fallback) => {
        try {
          const value = bound(key)
          return typeof value === 'string' && value !== '' && value !== key ? value : fallback
        } catch {
          return fallback
        }
      }
    }

    /**
     * The route the Session is on right now. The selection projection updates as soon as
     * a switch is submitted, which is what makes the cell disappear immediately instead
     * of waiting for the next request to log a new header.
     * @param {object | undefined} selection - the Host `modelSelection` projection value.
     * @param {object} value - the Host `deepseekCost` projection value.
     * @returns {string} the current provider id, or an empty string when unknown.
     */
    function currentProvider(selection, value) {
      const providerOf = (entry) => entry !== null && typeof entry === 'object'
        && typeof entry.provider === 'string' ? entry.provider : ''
      if (selection !== null && typeof selection === 'object') {
        const pending = providerOf(selection.pending)
        if (pending !== '') return pending
        const used = providerOf(selection.lastUsed)
        if (used !== '') return used
      }
      return typeof value.provider === 'string' ? value.provider : ''
    }

    /**
     * @param {object} value - the Host `deepseekCost` projection value.
     * @param {object} text - resolved visible strings.
     * @returns {string[]} tooltip lines.
     */
    function titleLines(value, text) {
      const tokens = value.tokens !== null && typeof value.tokens === 'object' ? value.tokens : {}
      const models = Array.isArray(value.models)
        ? value.models.filter((entry) => typeof entry === 'string' && entry !== '')
        : []
      const lines = [
        text.title,
        `${text.input} ${group(tokens.cacheMiss ?? 0)} · ${text.hit} ${group(tokens.cacheHit ?? 0)}`
          + ` · ${text.output} ${group(tokens.output ?? 0)}`,
        models.length > 0 ? `${text.model} ${models.join(' / ')}` : text.unknownModel,
      ]
      if ((tokens.peak ?? 0) > 0 && (tokens.offPeak ?? 0) > 0) {
        lines.push(`${text.peak} ${group(tokens.peak)} · ${text.offPeak} ${group(tokens.offPeak)}`)
      }
      if ((value.otherRouteTokens ?? 0) > 0) {
        lines.push(`${text.other} ${group(value.otherRouteTokens)}`)
      }
      return lines
    }

    /**
     * @param {object} ctx - Client plugin context.
     * @returns {Function} the dock cell component.
     */
    function createChip(ctx) {
      const locale = ctx !== undefined && ctx !== null && typeof ctx.get === 'function'
        ? ctx.get('locale')
        : undefined
      const translate = makeTranslate(locale)
      return function DeepSeekCostChip(props) {
        const localeId = useLocaleId(locale)
        const useProjection = props !== null && typeof props === 'object' ? props.useProjection : undefined
        const read = typeof useProjection === 'function' ? useProjection : () => undefined
        const value = read(PROJECTION_KEY)
        const selection = read(SELECTION_KEY)
        if (value === null || typeof value !== 'object') return null
        if (value.deepseek !== true) return null
        const provider = currentProvider(selection, value)
        if (provider !== '' && !/deepseek/i.test(provider)) return null
        const tokens = value.tokens !== null && typeof value.tokens === 'object' ? value.tokens : {}
        if (!(value.cost > 0) || !((tokens.total ?? 0) > 0)) return null

        const table = tableFor(localeId)
        const text = {}
        for (const key of Object.keys(table)) text[key] = translate(key, table[key])
        const currency = typeof value.currency === 'string' && value.currency !== '' ? value.currency : '¥'
        const amount = formatAmount(value.cost, currency)
        const lines = titleLines(value, text)
        return h(React.Fragment, null,
          h('style', { key: 'style' }, CSS),
          h('div', {
            key: 'chip',
            className: 'dcm-cost',
            role: 'img',
            title: lines.join('\n'),
            'aria-label': lines.join('，'),
          },
          h('span', { className: 'dcm-cost__amount' }, amount)))
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        for (const localeId of ['zh', 'en']) {
          try {
            ctx.locale.register(LOCALE_NS, localeId, TEXT[localeId])
          } catch {
            // Registration is cosmetic: the cell keeps its own fallback strings.
          }
        }
        const Chip = createChip(ctx)
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: 'deepseek-cost-meter',
          order: 2,
        }, Chip))
      },
    }
  },
})
