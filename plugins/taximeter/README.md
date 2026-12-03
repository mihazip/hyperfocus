# taximeter

A Claude Code mod that shows what the session costs, the context window and the
account limits on one line above the prompt.

```
 ≈$0.42  │  ☂  Showers  67% of context  134.4k / 200k  │  5h 24% ↻ 14:30  │  week 41% ↻ Sat 09:00  │  ▁▂█  ▲ +98.4k
```

## Install

Inside Claude Code:

```
/plugin install taximeter --marketplace mihazip/hyperfocus
```

Restart Claude Code. Part of the [hyperfocus](../../README.md) collection.

If you use `usage-weather` (the old name of this mod), remove it first:

```
/plugin uninstall usage-weather@hyperfocus
/plugin install taximeter@hyperfocus
```

## What the line shows

- The cost: the estimated cost of the session in US dollars, first on the line.
  The `≈` sign means an estimate. A `?` after the amount means that part of the
  cost has no known price. See "The cost" below.
- The forecast: an icon and a word, the percentage, and the tokens used. When
  auto-compact is on, the percentage shows how far the context is to the
  auto-compact point (`15% to compact`), and the tokens show as `124.7k / 167k`
  (used / auto-compact point). When auto-compact is off, the percentage is of
  the full window (`12% of context`) and the tokens show as used / window.
- The limits: one entry for each rate-limit window that the last API response
  reported. `5h` is the 5-hour window, `week` is the 7-day window, and `spend`
  is the spend limit of a Claude gateway. A different window shows under its
  own name.
- The chart: the last 12 context readings as block characters, and the change
  of the last turn.

| Percentage | Forecast |
| --- | --- |
| below 25% | ☀ Clear |
| 25 to 49% | ☁ Cloudy |
| 50 to 74% | ☂ Showers |
| 75 to 89% | ☇ Storm |
| 90% or more | ↯ Compact soon |

Above 100% the forecast stays at Compact soon, and the line shows the real
percentage.

A limit is green below 50%, yellow from 50%, and red from 80%.

The line adapts to the width of the band. Below 110 columns it drops the reset
times (`↻`). Below 80 columns it drops the chart.

## The cost

Both cost figures are estimates. They are not the bill.

The amount shows with two decimals (`$0.42`), and without decimals from $100. A
very small amount keeps two significant digits (`$0.0031`).

The mod uses one of two sources.

1. A normal session (Anthropic or a subscription). The mod shows the estimate of
   the Claude Code engine, the same figure as `/cost`. If the engine had to
   guess the price of a model, the line shows `?` after the amount.
2. An OpenRouter session. The mod detects it when `ANTHROPIC_BASE_URL` contains
   `openrouter.ai`. The engine does not know the prices of these models, so
   its figure is wrong there. The mod ignores it. Instead, the mod gets the
   price list from `https://openrouter.ai/api/v1/models` (public, no key) when
   the session starts. For each model response it multiplies the tokens (input,
   output, cache read and cache write) by the price of the model. If the list
   has no cache price, the mod uses the input price. If the list has no match
   for a model, the mod does not count that response and shows `?`.

The OpenRouter figure is the tokens times the list price of OpenRouter. The
provider that OpenRouter routes to can charge a different price. To see the
real bill, open [openrouter.ai/activity](https://openrouter.ai/activity).

The OpenRouter figure does not include the `$.model` calls of other mods. The
total starts again from zero after `/clear`.

## Limitations

- There is no monthly window. The engine reports only the windows of the
  account: `five_hour`, `seven_day`, and `spend_limit` on a gateway.
- The limits are empty when the account is not on a subscription, and before
  the first response of a session.
- The line shows no cost until the first response has a price.
- The band is one shared slot. Disable `token-weather` and other mods that draw
  the band above the prompt.
- The mod reads the auto-compact point from a local estimate of the engine
  (`$.session.usage` with `breakdown: 'summary'`). It sends no request. If the
  estimate is not available, the mod shows the percentage of the full window.
  The point updates when the context changes.

## Credits

The forecast is a fork of Token Weather from
[anthropics/claude-code-playground](https://github.com/anthropics/claude-code-playground)
(Copyright 2026 Anthropic PBC, Apache-2.0). This mod has the same license: see
[LICENSE](LICENSE). The changes to the original are the cost, the account
limits, the reset times, the `session.measure` and `turn.step` hooks, the state
in atoms and the colors.
