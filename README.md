# DeepSeek Harness 消耗金额插件（deepseek-cost-meter）

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的 Web GUI 装一个小读数：在输入框下方 token meter 那一行，实时显示**当前会话**在 DeepSeek 模型上花了多少钱。切到别的模型，读数立刻消失。

```
输入框
[ ring 42% ][ ¥1.56 ]     ← 插件在右侧追加的金额
```

## 它做什么

- **位置**：`conversation.composer.dock` 槽位，紧跟在自带的上下文计量（ring + 百分比）之后。
- **金额**：`¥1.56`，悬停（或读屏）给出输入 / 缓存命中 / 输出 token、高峰与空闲各自的 token、参与计价的模型，以及被排除的其他模型用量。
- **只对 DeepSeek 显示**：当前路由是 DeepSeek 才出现；用 `modelSelection` 投影判断，一切换模型就消失，不用等下一次请求。
- **按官方价目计价**：`deepseek-flash` / `deepseek-v4-pro` 的高峰、空闲两档单价内置，空闲价 = 高峰价的一半。
- **分时段判定**：北京时间周一至周五 9:00–12:00、14:00–18:00 为高峰，其余（含周末）为空闲；判定取**该次请求发生的时刻**，不因查看时间而变。

## 工作原理

token 数不是估的，取的是会话日志里 provider 上报的 `usage`：

| 计费档 | usage 字段 |
|---|---|
| 输入（缓存未命中） | `inputTokens` |
| 输入（缓存命中） | `cacheReadTokens` |
| 缓存写入 | `cacheWriteTokens`（DeepSeek 无单独价目，按未命中价） |
| 输出 | `outputTokens` |

- **Host 半**（`index.js`）注册一个会话投影 `deepseekCost`，从 `request/header`、`request/context` 取路由，从 `assistant/message`、`assistant/attempt` 取 usage，按「模型 × 价格档」分桶。
- **Client 半**（`client.js`，纯 JS，无需构建）从 `useProjection('deepseekCost')` 读值渲染。
- 金额在**读取时**计算，所以改价格会重算历史用量，且不会把高峰 token 按空闲价重算。

## 安装

本仓库是一个标准的 DSH bundle 包：`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，`dsh.client` 声明浏览器半。两种装法：

1. **界面**：DSH 的 **Plugins** 页面 → **Add plugin** → 选择本目录。
2. **让 Agent 装**：把它交给 DSH 的 `plugin_manager`，`action: install_bundle`，`target` 指向本目录的绝对路径。

装完后它是 profile 里的一个 bundle 行（`@local/deepseek-cost-meter`），刷新页面即可看到读数。`package.json` 里的 `@local/` 前缀只是本地包的占位命名，可以改成任何名字。

## 配置

改 `cordis.patch.yml` 的那一行即可（profile 的 patch 层会覆盖它）：

```yaml
- id: deepseek-cost-meter
  name: '@local/deepseek-cost-meter'
  config:
    currency: '¥'
    providers: [deepseek-official, deepseek-account]
    utcOffsetMinutes: 480
    peakWindows: [[9, 12], [14, 18]]
    holidays: []            # 中国法定节假日 'YYYY-MM-DD'
    prices:
      default: { peak: {...}, offPeak: {...} }
      models:
        deepseek-flash:  { peak: {...}, offPeak: {...} }
        deepseek-v4-pro: { peak: {...}, offPeak: {...} }
```

- `prices.default`：未列出的模型用它，内置默认等于 `deepseek-flash`。
- 某个模型只写一组扁平价格（如 `cacheHitInput`）时，高峰/空闲同价——旧配置仍可用。
- `holidays` 需要自己按官方公告填：插件没有内置调休日历，不填时节假日的工作时段会按高峰计价。

### 内置价目（元 / 百万 token）

| 模型 | 档 | 缓存命中 | 缓存未命中 | 输出 |
|---|---|---:|---:|---:|
| `deepseek-flash` | 高峰 | 0.04 | 2 | 8 |
| `deepseek-flash` | 空闲 | 0.02 | 1 | 4 |
| `deepseek-v4-pro` | 高峰 | 0.30 | 9 | 27 |
| `deepseek-v4-pro` | 空闲 | 0.15 | 4.5 | 13.5 |

## 测试

```powershell
node tests\cost-fold.test.mjs   # 19 项：时段边界、周末/节假日、两档单价、多模型、重试、替换、非 DeepSeek 排除
node tests\live-cost.mjs        # 从本机投影缓存重算某条会话的金额（调试用）
```

## 已知限制

- 法定节假日要自己填 `holidays`。
- 只算模型 token；Search / Fetch / OCR / TTS / ASR 这些按次、按页计费的项目不在金额内。
- 同一步骤内的重试按多次计费（与 DSH 内置 `tokenUsage` 投影一致）。
- 金额只在浏览器端展示，不写进会话日志，也不进入模型输入。
