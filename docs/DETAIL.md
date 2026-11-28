# DeepSeek 消耗金额

在输入框下方 token meter 那一行（`conversation.composer.dock`）追加一个小额金额读数，用它查看**当前会话**在 DeepSeek 模型上已经花掉多少钱。

## 显示什么

- 位置：紧跟在 Harness 自带的上下文计量（ring + 百分比）后面，同一行的右侧。
- 内容：`¥1.45` 这样的金额。悬停（或读屏）可拿到输入 / 缓存命中 / 输出的 token 明细、高峰与空闲各自的 token 量、参与计价的模型，以及被排除在外的其他模型用量。
- 出现条件：当前会话的**当前**模型路由属于 DeepSeek，并且已经结算过至少一次 DeepSeek usage。
- 隐藏条件：把会话切到非 DeepSeek 模型时立刻消失（依据 `modelSelection` 投影里已提交的选择）；会话如果先在其他模型上消耗、之后切到 DeepSeek，则只统计 DeepSeek 部分并正常显示。

## 金额怎么算

金额 = 各档 token × 该档单价 ÷ 1,000,000，按**每次尝试实际使用的模型**和**当时的时段档位**分别计价：

| 计费档 | usage 字段 |
|---|---|
| 输入（缓存未命中） | `inputTokens` |
| 输入（缓存命中） | `cacheReadTokens` |
| 缓存写入 | `cacheWriteTokens`（DeepSeek 无单独价目，按未命中输入价计） |
| 输出 | `outputTokens` |

token 数取自会话日志里 **provider 上报的 usage**（`assistant/message` / `assistant/attempt`），不做本地 tokenizer 估算。只有 DeepSeek 路由上的 attempt 进入金额，并按 attempt 当时的路由模型归组。

## 内置单价

单位：元 / 百万 token，与官方价目表一致（插件内置这套值，Config 里也可覆盖）：

| 模型 | 档 | 缓存命中 | 缓存未命中 | 输出 |
|---|---|---:|---:|---:|
| `deepseek-flash` | 高峰 | 0.04 | 2 | 8 |
| `deepseek-flash` | 空闲 | 0.02 | 1 | 4 |
| `deepseek-v4-pro` | 高峰 | 0.30 | 9 | 27 |
| `deepseek-v4-pro` | 空闲 | 0.15 | 4.5 | 13.5 |

时段规则按官方定义：**北京时间**周一至周五 9:00–12:00、14:00–18:00 为高峰；其余时段（含周末、法定节假日全天）为空闲，价格是高峰的一半。判定用的是**该次请求发生的时刻**（请求头事件时间），不是查看时的当前时间，所以跨时段的历史用量不会被重新分档。

## 配置

```yaml
- id: deepseek-cost-meter
  name: '@local/deepseek-cost-meter'
  config:
    currency: '¥'
    providers: [deepseek-official, deepseek-account]
    utcOffsetMinutes: 480     # 高峰时段按这个时区判定，默认北京时间
    peakWindows: [[9, 12], [14, 18]]
    holidays: []              # 中国法定节假日，'YYYY-MM-DD'
    prices:
      default: { peak: {...}, offPeak: {...} }
      models:
        deepseek-flash:  { peak: {...}, offPeak: {...} }
        deepseek-v4-pro: { peak: {...}, offPeak: {...} }
```

- `prices.default`：未列出的模型用它；内置默认等于 `deepseek-flash`。
- 每个模型也可以只写一组扁平价格（如 `cacheHitInput`），此时高峰/空闲同价——旧配置仍可用。
- 改价后已记录的用量会按新价重算：金额在读取时计算，不写进会话日志。

## 已知限制

- **法定节假日要自己填。** 插件只按「周一至周五 + `peakWindows`」判档，没有内置调休日历；不填 `holidays` 时，节假日的 9–12 / 14–18 会按高峰计价。要精确就按官方公告把日期写进 `holidays`。
- **只算模型 token。** Search API、Fetch API、文件解析/OCR、语音这些按次或按页计费的项目不在金额内；官方自 2026-11-18 12:00 起也不再对服务端搜索工具调用单独计费。
- **重试按多次计费。** 同一步骤内的重试是新的一次计费尝试（与内置 `tokenUsage` 投影一致），按各自上报的 usage 累加。
- **其他模型的用量不计入。** 悬停提示会显示被排除的 token 数量。
- **只在浏览器端展示。** 金额不写入会话日志、不进入模型输入，也不改变任何请求。
