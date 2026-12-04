# Liquidity Sweep + Order Block Pullback Strategy (Historic Backtest)

This document specifies the **5-Minute Liquidity Sweep & Order Block Pullback** strategy implemented in `dhan-trader-api` (`LiquiditySweepModule`) and `dhan-trader-ui` (`/liquidity-sweep`).

> **Scope**: The feature runs exclusively as a **historic data backtest** against 5-minute OHLCV candles stored in Google Cloud Firestore (`historical_candles/NIFTY50_5M` and `historical_candles/BANKNIFTY_5M`). Real-time webhook scanning, Cloud Scheduler polling, and Telegram notifications are not used.

---

## 1. Core Strategy Concept

The strategy looks for **stop-hunt / liquidity sweeps** at key reference levels on 5-minute index charts, waits for a **structural impulse** that confirms an **Order Block (OB)**, and enters only when price **pulls back to retest** the Order Block extreme:

```text
1. Liquidity Sweep        ──▶  Price wicks/trades beyond PDH/PDL (or custom level) before IST cutoff
2. Order Block + Impulse  ──▶  Impulse candle closes past the last opposite-color candle's high/low
3. Pullback Retest Entry  ──▶  Price returns to touch OB.high (BUY) or OB.low (SELL)
4. Intraday Evaluation    ──▶  Track Max Favorable, Max Adverse, and EOD Close P&L on entry day
```

---

## 2. Step-by-Step Rules

### Step 1: Liquidity Reference Level
Candles are grouped chronologically by IST trading date (`YYYY-MM-DD`, `09:15`–`15:25` IST). Two reference modes are supported:

- **`PDH_PDL` (Previous Day High / Low — Default)**:
  - **BUY setup**: Targets Previous Day Low (`PDL = min(prevDay.low)`).
  - **SELL setup**: Targets Previous Day High (`PDH = max(prevDay.high)`).
  - *Buffer handling*: When `fromDate` / `fromMonth` are specified, the engine automatically loads the preceding calendar month so Day 1 of the requested window has a valid prior trading day. When no dates are specified, it loads up to the last **12 full calendar months** (and drops a partial leading day if the 20,000-candle cap is reached) so `PDH`/`PDL` is never computed from a truncated day.
- **`CUSTOM_LEVEL`**:
  - Evaluates a user-specified horizontal `customLevel` across each selected trading day.

### Step 2: Sweep Trigger (Before Cutoff)
A 5-minute candle `[epoch, epoch + 300)` is eligible only if its **close time** in IST is at or before `cutoffTimeIst` (default `15:00` IST — i.e., the `14:55` candle closing at `15:00` is the last eligible bar).

- **BUY sweep**: First eligible candle on the day with `candle.low < referenceLevel`.
- **SELL sweep**: First eligible candle on the day with `candle.high > referenceLevel`.

At most one `BUY` setup and/or one `SELL` setup are evaluated per trading day (controlled by `side`: `BUY`, `SELL`, or `BOTH`).

### Step 3: Max Sweep Depth Filter, Order Block & Impulse Confirmation
Starting from the sweep candle (`sweepIdx`) up to `cutoffTimeIst`, the engine enforces **`maxSweepDistancePts`** (default **`40` pts for `NIFTY50`**, **`100` pts for `BANKNIFTY`**; `0` = unlimited) and tracks the **last opposite-color candle** (`orderBlockCandle`) immediately preceding a qualifying **impulse candle** (`impulseCandle`):

- **Breakout Rejection (`maxSweepDistancePts`)**: If price travels beyond `referenceLevel` by more than `maxSweepDistancePts` (`referenceLevel - low > maxSweepDistancePts` for `BUY`, or `high - referenceLevel > maxSweepDistancePts` for `SELL`) at any bar from `sweepIdx` up to and including the impulse bar before reversing, the move is treated as a **breakout rather than a liquidity sweep** and discarded.
- **Order Block + Impulse**:

| Direction | Opposite Candle (Order Block) | Impulse Candle Requirement | Entry Level (`entryPrice`) |
|---|---|---|---|
| **BUY** | Last **red** candle (`close < open`) | **Green** candle (`close > open`) closing above OB high (`impulse.close > ob.high`) | `ob.high` |
| **SELL** | Last **green** candle (`close > open`) | **Red** candle (`close < open`) closing below OB low (`impulse.close < ob.low`) | `ob.low` |

- Doji candles (`close === open`) do not overwrite the tracked opposite-color Order Block candle.
- If the sweep candle itself is already the impulse direction, the engine checks the candle immediately before the sweep (`sweepIdx - 1`) if it is opposite-colored, or continues scanning until an opposite-color OB + impulse break forms.
- If no impulse breaks an Order Block before `cutoffTimeIst`, the setup terminates as **`EXPIRED_CUTOFF`**.

### Step 4: Pullback Retest Entry
Once the Order Block and impulse confirm, the engine scans subsequent 5-minute candles starting from `impulseIdx + 1` (before `cutoffTimeIst` on each day) for up to `maxRetestDays` trading days (`0` = same-day only, default `5`, max `30`):

- **Gap Invalidation**: If a candle opens cleanly past the Order Block's outer extreme before touching `entryPrice` (`candle.open < ob.low` for `BUY`, `candle.open > ob.high` for `SELL`), the setup is invalidated (`NO_RETEST`).
- **Fill Condition**:
  - **BUY**: `candle.low <= entryPrice` → filled at `entryPrice = ob.high`.
  - **SELL**: `candle.high >= entryPrice` → filled at `entryPrice = ob.low`.
- If price does not retest `entryPrice` within `maxRetestDays`, the setup is recorded as **`NO_RETEST`** (preserving the calculated `entryPrice`, `orderBlockCandle`, and `impulseCandle` for inspection).

### Step 5: Fixed Stop Loss & Intraday Evaluation (On Entry Day)
For every filled setup, the engine simulates bar-by-bar risk management from `entryCandle` through the EOD close of `entryDateIst` using a configurable **`stopLossPts`** (default **`12`** points; `0` disables SL):

- **Stop Loss Price (`stopLossPrice`)**:
  - **BUY**: `entryPrice - stopLossPts`
  - **SELL**: `entryPrice + stopLossPts`
- **Entry-bar evaluation**: Only adverse movement past `entryPrice` (`entryPrice - entryCandle.low` for `BUY`; `entryCandle.high - entryPrice` for `SELL`) is evaluated on `entryCandle`. If `entryCandle` touches or gaps past `stopLossPrice`, the trade closes immediately as **`STOP_LOSS_HIT`** (`-12` pts on intraday touch, or at `entryCandle.open` on a gap past SL).
- **Post-entry bars** (`entryCandleIdx + 1` through EOD of `entryDateIst`):
  - If a bar opens or wicks past `stopLossPrice`, the trade closes immediately as **`STOP_LOSS_HIT`** (`exitReason = 'STOP_LOSS'`) and excursion tracking stops.
  - Otherwise, `maxFavorableMovePts` and `maxAdverseMovePts` update until EOD (`15:25` IST), closing as **`EOD_EXIT`** (`exitReason = 'EOD_CLOSE'`, `pnlPts = eodClosePrice - entryPrice` for `BUY`, `entryPrice - eodClosePrice` for `SELL`).
- `isWin` is `true` when `pnlPts > 0`.

---

## 3. Verified Walkthrough (`NIFTY 50`: Sweep Depth + OB Pullback + 12-pt SL)

1. **Previous Day (`2025-10-31`)**: Example `PDL = 25,711.20`.
2. **Breakout vs Sweep Filter (`maxSweepDistancePts = 40`)**:
   - If `NIFTY50` drops more than **40 pts** below PDL (`< 25,671.20`) before reversing (e.g., `2025-11-03` dipped to `25,645.50` = `65.70` pts below PDL), it is classified as a **breakout** and filtered out under the default `40`-pt rule (widening `maxSweepDistancePts` or setting `0` includes deeper reversals).
   - When price stays within `40` pts of PDL/PDH and an opposite-color Order Block + impulse candle forms before `15:00 IST`, `entryPrice` is set to `ob.high` (`BUY`) or `ob.low` (`SELL`), with `stopLossPrice = entryPrice -/+ 12`.
3. **Pullback Entry & 12-pt SL**: Price must retest `entryPrice` within `maxRetestDays` (`0–30`), then exits at `STOP_LOSS_HIT` (`-12` pts) or `EOD_EXIT`.

---

## 4. REST API Reference

Base controller: [liquidity-sweep.controller.ts](file:///Users/sarangsaraf/git/dhan-trader-api/src/liquidity-sweep/liquidity-sweep.controller.ts) (Bearer JWT protected).

### `GET /api/liquidity-sweep/available-data`
Returns Firestore 5-minute dataset availability and month coverage for `NIFTY50` and `BANKNIFTY`.

### `POST /api/liquidity-sweep/backtest`
Request body ([RunHistoricalSweepTestDto](file:///Users/sarangsaraf/git/dhan-trader-api/src/liquidity-sweep/dto/liquidity-sweep.dto.ts)):

| Field | Type | Default | Description |
|---|---|---|---|
| `index` | `'NIFTY50' \| 'BANKNIFTY'` | Required | Stored Firestore 5m dataset |
| `mode` | `'PDH_PDL' \| 'CUSTOM_LEVEL'` | `'PDH_PDL'` | Liquidity reference mode |
| `side` | `'BUY' \| 'SELL' \| 'BOTH'` | `'BOTH'` | Sweep direction filter |
| `fromDate` / `toDate` | `YYYY-MM-DD` | — | Inclusive IST date window |
| `fromMonth` / `toMonth` | `YYYY-MM` | Last 12 months | Inclusive IST month window (ignored if date set) |
| `customLevel` | `number` | — | Required when `mode = 'CUSTOM_LEVEL'` |
| `cutoffTimeIst` | `HH:MM` | `'15:00'` | Intraday IST cutoff for sweeps, impulses & fills |
| `maxRetestDays` | `0–30` | `5` | Max trading days to wait for OB pullback (`0` = same day) |
| `stopLossPts` | `0–500` | `12` | Fixed stop loss in points from entry (`0` disables SL) |
| `maxSweepDistancePts` | `0–2000` | `40` (`NIFTY50`) / `100` (`BANKNIFTY`) | Max points beyond reference level before reversal (`0` = unlimited) |

Returns `summary` (`totalDaysEvaluated`, `totalCandlesAnalyzed`, `totalSweepsTriggered`, `impulsesConfirmed`, `entriesFilled`, `stopLossHits`, `eodExits`, `noRetestCount`, `expiredAtCutoff`, `winCount`, `winRatePct`, `totalPnlPts`, `avgMaxFavorablePts`, `avgMaxAdversePts`) and `setups[]`. Setups can be plotted either per-trade on a **max 3-day 5m chart** (`PDL/PDH`, `SWEEP`, `OB`, `IMPULSE`, `ENTRY`, `SL`) or all together on the **Overall Chart** (`SweepTradeChartComponent`).

---

## 5. Key Files & Tests

- **Backend**:
  - [liquidity-sweep.service.ts](file:///Users/sarangsaraf/git/dhan-trader-api/src/liquidity-sweep/liquidity-sweep.service.ts)
  - [liquidity-sweep.controller.ts](file:///Users/sarangsaraf/git/dhan-trader-api/src/liquidity-sweep/liquidity-sweep.controller.ts)
  - [liquidity-sweep.dto.ts](file:///Users/sarangsaraf/git/dhan-trader-api/src/liquidity-sweep/dto/liquidity-sweep.dto.ts)
  - [liquidity-sweep.module.ts](file:///Users/sarangsaraf/git/dhan-trader-api/src/liquidity-sweep/liquidity-sweep.module.ts)
  - Unit & E2E tests: [liquidity-sweep.service.spec.ts](file:///Users/sarangsaraf/git/dhan-trader-api/tests/liquidity-sweep.service.spec.ts), [liquidity-sweep.e2e-spec.ts](file:///Users/sarangsaraf/git/dhan-trader-api/tests/liquidity-sweep.e2e-spec.ts)
- **Frontend (`dhan-trader-ui`)**:
  - [liquidity-sweep.component.ts](file:///Users/sarangsaraf/git/dhan-trader-ui/src/app/features/liquidity-sweep/liquidity-sweep.component.ts)
  - [liquidity-sweep.service.ts](file:///Users/sarangsaraf/git/dhan-trader-ui/src/app/core/api/liquidity-sweep.service.ts)
  - [liquidity-sweep.models.ts](file:///Users/sarangsaraf/git/dhan-trader-ui/src/app/core/models/liquidity-sweep.models.ts)
