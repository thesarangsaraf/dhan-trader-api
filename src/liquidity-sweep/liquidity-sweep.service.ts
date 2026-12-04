import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  HistoricalCandle,
  HistoricalDataService,
  HistoricalIndexKey,
} from '../historical-data/historical-data.service';
import {
  LiquiditySweepSide,
  RunHistoricalSweepTestDto,
  SweepDirectionFilter,
  SweepReferenceMode,
} from './dto/liquidity-sweep.dto';

export type HistoricalSweepOutcomeStatus =
  | 'STOP_LOSS_HIT'
  | 'EOD_EXIT'
  | 'NO_RETEST'
  | 'EXPIRED_CUTOFF';

export type HistoricalSweepExitReason = 'STOP_LOSS' | 'EOD_CLOSE';

export interface CandleSnapshot {
  epoch: number;
  timeIst: string;
  open: number;
  high: number;
  low: number;
  close: number;
  isGreen: boolean;
  isRed: boolean;
}

export interface HistoricalSweepSetup {
  id: string;
  dateIst: string;
  index: HistoricalIndexKey;
  symbol: string;
  side: LiquiditySweepSide;
  referenceMode: SweepReferenceMode;
  referenceDateIst: string | null;
  referenceLevel: number;
  sweepCandle: CandleSnapshot;
  orderBlockCandle: CandleSnapshot | null;
  impulseCandle: CandleSnapshot | null;
  entryCandle: CandleSnapshot | null;
  exitCandle: CandleSnapshot | null;
  status: HistoricalSweepOutcomeStatus;
  exitReason: HistoricalSweepExitReason | null;
  entryPrice: number | null;
  stopLossPrice: number | null;
  exitPrice: number | null;
  entryDateIst: string | null;
  eodClosePrice: number | null;
  pnlPts: number | null;
  maxFavorableMovePts: number | null;
  maxAdverseMovePts: number | null;
  isWin: boolean | null;
}

export interface HistoricalSweepBacktestSummary {
  totalDaysEvaluated: number;
  totalCandlesAnalyzed: number;
  totalSweepsTriggered: number;
  impulsesConfirmed: number;
  entriesFilled: number;
  stopLossHits: number;
  eodExits: number;
  noRetestCount: number;
  expiredAtCutoff: number;
  buySetups: number;
  sellSetups: number;
  winCount: number;
  winRatePct: number;
  totalPnlPts: number;
  avgMaxFavorablePts: number;
  avgMaxAdversePts: number;
}

export interface AvailableHistoricalDataset {
  index: HistoricalIndexKey;
  symbol: string;
  storedInFirestore: boolean;
  totalCandles: number;
  firstMonth: string | null;
  lastMonth: string | null;
  months: string[];
  updatedAt: string | null;
}

export interface HistoricalSweepBacktestResponse {
  success: boolean;
  index: HistoricalIndexKey;
  symbol: string;
  mode: SweepReferenceMode;
  sideFilter: SweepDirectionFilter;
  cutoffTimeIst: string;
  maxRetestDays: number;
  stopLossPts: number;
  maxSweepDistancePts: number;
  fromMonth: string | null;
  toMonth: string | null;
  fromDate: string | null;
  toDate: string | null;
  customLevel: number | null;
  monthsRead: string[];
  summary: HistoricalSweepBacktestSummary;
  setups: HistoricalSweepSetup[];
}

interface TradingDayGroup {
  dateIst: string;
  candles: HistoricalCandle[];
  dayHigh: number;
  dayLow: number;
}

function roundPts(value: number): number {
  return Math.round(value * 100) / 100;
}

function shiftMonth(monthStr: string, delta: number): string {
  const [yearStr, mStr] = monthStr.split('-');
  const totalMonths = Number.parseInt(yearStr, 10) * 12 + (Number.parseInt(mStr, 10) - 1) + delta;
  const year = Math.floor(totalMonths / 12);
  const month = (totalMonths % 12) + 1;
  return `${year}-${String(month).padStart(2, '0')}`;
}

@Injectable()
export class LiquiditySweepService {
  constructor(private readonly historicalDataService: HistoricalDataService) {}

  /**
   * Report stored historical 5-minute datasets available for sweep backtesting.
   */
  async getAvailableDatasets(): Promise<{
    success: boolean;
    datasets: AvailableHistoricalDataset[];
  }> {
    const keys: HistoricalIndexKey[] = ['NIFTY50', 'BANKNIFTY'];
    const statuses = await Promise.all(keys.map((k) => this.historicalDataService.getStatus(k)));

    const datasets: AvailableHistoricalDataset[] = keys.map((key, idx) => {
      const cfg = HistoricalDataService.getIndexConfig(key);
      const st = statuses[idx];
      return {
        index: key,
        symbol: cfg.symbol,
        storedInFirestore: st.storedInFirestore,
        totalCandles: st.metadata?.totalCandles ?? 0,
        firstMonth: st.metadata?.firstMonth ?? null,
        lastMonth: st.metadata?.lastMonth ?? null,
        months: st.metadata?.months ?? [],
        updatedAt: st.metadata?.updatedAt ?? null,
      };
    });

    return { success: true, datasets };
  }

  /**
   * Run a historical liquidity sweep + Order Block pullback backtest with fixed stop loss:
   * 1. Detect sweep of reference level (PDH/PDL from yesterday D-1 or unswept day-before-yesterday D-2, or custom level) before IST cutoff.
   * 2. Detect impulse candle breaking the last opposite candle (Order Block) high (BUY) or low (SELL).
   * 3. Wait for price pullback/retest to OB.high (BUY) or OB.low (SELL) as the entry price.
   * 4. Simulate bar-by-bar fixed Stop Loss (default 12 pts) through EOD on the entry day.
   */
  async runHistoricalBacktest(dto: RunHistoricalSweepTestDto): Promise<HistoricalSweepBacktestResponse> {
    const indexKey = dto.index as unknown as HistoricalIndexKey;
    const mode = dto.mode ?? SweepReferenceMode.PDH_PDL;
    const sideFilter = dto.side ?? SweepDirectionFilter.BOTH;
    const cutoffTimeIst = dto.cutoffTimeIst || '15:00';
    const maxRetestDays = dto.maxRetestDays ?? 5;
    const stopLossPts = dto.stopLossPts ?? 12;
    const defaultMaxSweep = indexKey === 'BANKNIFTY' ? 100 : 40;
    const maxSweepDistancePts =
      dto.maxSweepDistancePts !== undefined ? Number(dto.maxSweepDistancePts) : defaultMaxSweep;

    if (mode === SweepReferenceMode.CUSTOM_LEVEL && (!dto.customLevel || dto.customLevel <= 0)) {
      throw new BadRequestException('customLevel must be a positive number when mode is CUSTOM_LEVEL');
    }

    const fromDate = dto.fromDate || null;
    const toDate = dto.toDate || null;
    if (fromDate && toDate && fromDate > toDate) {
      throw new BadRequestException('fromDate must be on or before toDate');
    }

    let requestedFromMonth = fromDate ? fromDate.slice(0, 7) : dto.fromMonth || null;
    let requestedToMonth = toDate ? toDate.slice(0, 7) : dto.toMonth || null;
    if (requestedFromMonth && requestedToMonth && requestedFromMonth > requestedToMonth) {
      throw new BadRequestException('fromMonth must be on or before toMonth');
    }

    // When no range is passed, align to up to 12 full calendar months so the earliest day is never sliced mid-session.
    if (!requestedFromMonth && !requestedToMonth) {
      const status = await this.historicalDataService.getStatus(indexKey);
      const months = status.metadata?.months || [];
      if (months.length > 0) {
        const startIdx = Math.max(0, months.length - 12);
        requestedFromMonth = months[startIdx];
        requestedToMonth = months[months.length - 1];
      }
    }

    const fetchFromMonth =
      requestedFromMonth && mode === SweepReferenceMode.PDH_PDL
        ? shiftMonth(requestedFromMonth, -1)
        : requestedFromMonth || undefined;
    const fetchToMonth =
      requestedToMonth && maxRetestDays > 0
        ? shiftMonth(requestedToMonth, 1)
        : requestedToMonth || undefined;

    const candlesRes = await this.historicalDataService.getFiveMinCandles(indexKey, {
      fromMonth: fetchFromMonth,
      toMonth: fetchToMonth,
      limit: 20000,
    });

    if (!candlesRes.candles || candlesRes.candles.length === 0) {
      throw new NotFoundException(
        `No historical 5m candles found in Firestore for ${indexKey}. Please sync historical data first.`,
      );
    }

    const dayGroups = this.groupCandlesByDay(candlesRes.candles, candlesRes.candles.length >= 20000);
    const sidesToCheck: LiquiditySweepSide[] =
      sideFilter === SweepDirectionFilter.BOTH
        ? [LiquiditySweepSide.BUY, LiquiditySweepSide.SELL]
        : [sideFilter as unknown as LiquiditySweepSide];

    const setups: HistoricalSweepSetup[] = [];
    let totalDaysEvaluated = 0;
    let totalCandlesAnalyzed = 0;

    for (let i = 0; i < dayGroups.length; i++) {
      const day = dayGroups[i];
      if (!this.isDateInRequestedRange(day.dateIst, fromDate, toDate, requestedFromMonth, requestedToMonth)) {
        continue;
      }

      const prevDay = i > 0 ? dayGroups[i - 1] : null;
      if (mode === SweepReferenceMode.PDH_PDL && !prevDay) {
        continue;
      }

      totalDaysEvaluated += 1;
      totalCandlesAnalyzed += day.candles.length;

      for (const side of sidesToCheck) {
        const candidates = this.buildReferenceCandidates(
          dayGroups,
          i,
          side,
          mode,
          dto.customLevel,
        );

        const daySideSetups: HistoricalSweepSetup[] = [];
        for (const candidate of candidates) {
          const setup = this.evaluateDaySide({
            indexKey,
            symbol: candlesRes.symbol,
            dayGroups,
            dayIndex: i,
            side,
            mode,
            referenceLevel: candidate.referenceLevel,
            referenceDateIst: candidate.referenceDateIst,
            idSuffix: candidate.idSuffix,
            cutoffTimeIst,
            maxRetestDays,
            stopLossPts,
            maxSweepDistancePts,
          });

          if (!setup) continue;

          const isDuplicateTrigger = daySideSetups.some(
            (existing) =>
              existing.sweepCandle.epoch === setup.sweepCandle.epoch &&
              (existing.orderBlockCandle?.epoch ?? null) === (setup.orderBlockCandle?.epoch ?? null),
          );
          if (!isDuplicateTrigger) {
            daySideSetups.push(setup);
            setups.push(setup);
          }
        }
      }
    }

    return {
      success: true,
      index: indexKey,
      symbol: candlesRes.symbol,
      mode,
      sideFilter,
      cutoffTimeIst,
      maxRetestDays,
      stopLossPts,
      maxSweepDistancePts,
      fromMonth: requestedFromMonth,
      toMonth: requestedToMonth,
      fromDate,
      toDate,
      customLevel: mode === SweepReferenceMode.CUSTOM_LEVEL ? Number(dto.customLevel) : null,
      monthsRead: candlesRes.monthsRead,
      summary: this.buildSummary(totalDaysEvaluated, totalCandlesAnalyzed, setups),
      setups,
    };
  }

  private groupCandlesByDay(candles: HistoricalCandle[], dropPotentiallyTruncatedFirstDay: boolean): TradingDayGroup[] {
    const sorted = [...candles].sort((a, b) => a.epoch - b.epoch);
    const byDate = new Map<string, HistoricalCandle[]>();

    for (const c of sorted) {
      const dateIst = c.timestampIST.slice(0, 10);
      const list = byDate.get(dateIst);
      if (list) {
        list.push(c);
      } else {
        byDate.set(dateIst, [c]);
      }
    }

    const groups: TradingDayGroup[] = [];
    for (const [dateIst, list] of byDate.entries()) {
      let dayHigh = -Infinity;
      let dayLow = Infinity;
      for (const c of list) {
        if (c.high > dayHigh) dayHigh = c.high;
        if (c.low < dayLow) dayLow = c.low;
      }
      groups.push({ dateIst, candles: list, dayHigh, dayLow });
    }

    groups.sort((a, b) => a.dateIst.localeCompare(b.dateIst));

    if (
      dropPotentiallyTruncatedFirstDay &&
      groups.length > 1 &&
      groups[0].candles[0]?.timestampIST.slice(11, 16) > '09:30'
    ) {
      groups.shift();
    }

    return groups;
  }

  private isDateInRequestedRange(
    dateIst: string,
    fromDate: string | null,
    toDate: string | null,
    fromMonth: string | null,
    toMonth: string | null,
  ): boolean {
    if (fromDate && dateIst < fromDate) return false;
    if (toDate && dateIst > toDate) return false;
    const month = dateIst.slice(0, 7);
    if (!fromDate && fromMonth && month < fromMonth) return false;
    if (!toDate && toMonth && month > toMonth) return false;
    return true;
  }

  private isCandleBeforeCutoff(candle: HistoricalCandle, cutoffTimeIst: string): boolean {
    const closeIstHHMM = HistoricalDataService.epochToIstString(candle.epoch + 300).slice(11, 16);
    return closeIstHHMM <= cutoffTimeIst;
  }

  private findOrderBlockAndImpulse(
    candles: HistoricalCandle[],
    sweepIdx: number,
    side: LiquiditySweepSide,
    referenceLevel: number,
    maxSweepDistancePts: number,
    cutoffTimeIst: string,
  ): { obIdx: number; impulseIdx: number; breakoutExceeded: boolean } {
    const isOpposite = (c: HistoricalCandle) =>
      side === LiquiditySweepSide.BUY ? c.close < c.open : c.close > c.open;
    const isImpulseColor = (c: HistoricalCandle) =>
      side === LiquiditySweepSide.BUY ? c.close > c.open : c.close < c.open;

    let lastOppositeIdx = sweepIdx > 0 && isOpposite(candles[sweepIdx - 1]) ? sweepIdx - 1 : -1;

    for (let k = sweepIdx; k < candles.length; k++) {
      const c = candles[k];
      if (!this.isCandleBeforeCutoff(c, cutoffTimeIst)) break;

      if (maxSweepDistancePts > 0) {
        const excursion =
          side === LiquiditySweepSide.BUY ? referenceLevel - c.low : c.high - referenceLevel;
        if (excursion > maxSweepDistancePts) {
          return { obIdx: -1, impulseIdx: -1, breakoutExceeded: true };
        }
      }

      if (isOpposite(c)) {
        lastOppositeIdx = k;
        continue;
      }

      if (isImpulseColor(c) && lastOppositeIdx !== -1) {
        const ob = candles[lastOppositeIdx];
        const brokeOb = side === LiquiditySweepSide.BUY ? c.close > ob.high : c.close < ob.low;
        if (brokeOb) {
          return { obIdx: lastOppositeIdx, impulseIdx: k, breakoutExceeded: false };
        }
      }
    }

    return { obIdx: -1, impulseIdx: -1, breakoutExceeded: false };
  }

  private findPullbackEntry(params: {
    dayGroups: TradingDayGroup[];
    startDayIndex: number;
    impulseIdx: number;
    side: LiquiditySweepSide;
    entryLevel: number;
    obInvalidationLevel: number;
    cutoffTimeIst: string;
    maxRetestDays: number;
  }): { entryDayIndex: number; entryCandleIdx: number } | null {
    const {
      dayGroups,
      startDayIndex,
      impulseIdx,
      side,
      entryLevel,
      obInvalidationLevel,
      cutoffTimeIst,
      maxRetestDays,
    } = params;

    const lastDayIndex = Math.min(dayGroups.length - 1, startDayIndex + maxRetestDays);

    for (let d = startDayIndex; d <= lastDayIndex; d++) {
      const dayCandles = dayGroups[d].candles;
      const startCandleIdx = d === startDayIndex ? impulseIdx + 1 : 0;

      for (let m = startCandleIdx; m < dayCandles.length; m++) {
        const c = dayCandles[m];
        if (!this.isCandleBeforeCutoff(c, cutoffTimeIst)) break;

        const gappedPastOb =
          side === LiquiditySweepSide.BUY ? c.open < obInvalidationLevel : c.open > obInvalidationLevel;
        if (gappedPastOb) {
          return null;
        }

        const touchedEntry = side === LiquiditySweepSide.BUY ? c.low <= entryLevel : c.high >= entryLevel;
        if (touchedEntry) {
          return { entryDayIndex: d, entryCandleIdx: m };
        }
      }
    }

    return null;
  }

  private simulateTradeOutcome(params: {
    entryDayCandles: HistoricalCandle[];
    entryCandleIdx: number;
    side: LiquiditySweepSide;
    entryPrice: number;
    stopLossPrice: number | null;
    stopLossPts: number;
  }): {
    status: 'STOP_LOSS_HIT' | 'EOD_EXIT';
    exitReason: HistoricalSweepExitReason;
    exitCandle: HistoricalCandle;
    exitPrice: number;
    eodClosePrice: number;
    pnlPts: number;
    maxFavorableMovePts: number;
    maxAdverseMovePts: number;
  } {
    const { entryDayCandles, entryCandleIdx, side, entryPrice, stopLossPrice, stopLossPts } = params;
    const isBuy = side === LiquiditySweepSide.BUY;
    const entryCandle = entryDayCandles[entryCandleIdx];
    const eodCandle = entryDayCandles[entryDayCandles.length - 1];
    const eodClosePrice = eodCandle.close;

    const checkStopHit = (bar: HistoricalCandle): number | null => {
      if (stopLossPrice === null || stopLossPts <= 0) return null;
      const gappedPastSl = isBuy ? bar.open <= stopLossPrice : bar.open >= stopLossPrice;
      if (gappedPastSl) {
        return bar.open;
      }
      const touchedSl = isBuy ? bar.low <= stopLossPrice : bar.high >= stopLossPrice;
      return touchedSl ? stopLossPrice : null;
    };

    let maxFav = 0;
    let maxAdv = 0;

    // 1. Evaluate entry bar: only adverse movement past entryPrice is guaranteed post-fill.
    const entrySlExit = checkStopHit(entryCandle);
    if (entrySlExit !== null) {
      const slLoss = Math.max(0, isBuy ? entryPrice - entrySlExit : entrySlExit - entryPrice);
      return {
        status: 'STOP_LOSS_HIT',
        exitReason: 'STOP_LOSS',
        exitCandle: entryCandle,
        exitPrice: roundPts(entrySlExit),
        eodClosePrice: roundPts(eodClosePrice),
        pnlPts: roundPts(isBuy ? entrySlExit - entryPrice : entryPrice - entrySlExit),
        maxFavorableMovePts: 0,
        maxAdverseMovePts: roundPts(slLoss),
      };
    }

    maxAdv = Math.max(0, isBuy ? entryPrice - entryCandle.low : entryCandle.high - entryPrice);

    // 2. Evaluate subsequent 5m bars on the entry day until SL or EOD close.
    for (let m = entryCandleIdx + 1; m < entryDayCandles.length; m++) {
      const bar = entryDayCandles[m];
      const slExit = checkStopHit(bar);
      if (slExit !== null) {
        const slLoss = Math.max(0, isBuy ? entryPrice - slExit : slExit - entryPrice);
        return {
          status: 'STOP_LOSS_HIT',
          exitReason: 'STOP_LOSS',
          exitCandle: bar,
          exitPrice: roundPts(slExit),
          eodClosePrice: roundPts(eodClosePrice),
          pnlPts: roundPts(isBuy ? slExit - entryPrice : entryPrice - slExit),
          maxFavorableMovePts: roundPts(maxFav),
          maxAdverseMovePts: roundPts(Math.max(maxAdv, slLoss)),
        };
      }

      const fav = isBuy ? bar.high - entryPrice : entryPrice - bar.low;
      const adv = isBuy ? entryPrice - bar.low : bar.high - entryPrice;
      if (fav > maxFav) maxFav = fav;
      if (adv > maxAdv) maxAdv = adv;
    }

    const eodPnl = isBuy ? eodClosePrice - entryPrice : entryPrice - eodClosePrice;
    return {
      status: 'EOD_EXIT',
      exitReason: 'EOD_CLOSE',
      exitCandle: eodCandle,
      exitPrice: roundPts(eodClosePrice),
      eodClosePrice: roundPts(eodClosePrice),
      pnlPts: roundPts(eodPnl),
      maxFavorableMovePts: roundPts(maxFav),
      maxAdverseMovePts: roundPts(maxAdv),
    };
  }

  private buildReferenceCandidates(
    dayGroups: TradingDayGroup[],
    dayIndex: number,
    side: LiquiditySweepSide,
    mode: SweepReferenceMode,
    customLevel?: number,
  ): Array<{ referenceLevel: number; referenceDateIst: string | null; idSuffix: string }> {
    if (mode === SweepReferenceMode.CUSTOM_LEVEL) {
      return [
        {
          referenceLevel: Number(customLevel),
          referenceDateIst: null,
          idSuffix: '',
        },
      ];
    }

    const prevDay = dayGroups[dayIndex - 1];
    const dayBeforePrev = dayIndex > 1 ? dayGroups[dayIndex - 2] : null;
    const isBuy = side === LiquiditySweepSide.BUY;

    const candidates: Array<{ referenceLevel: number; referenceDateIst: string | null; idSuffix: string }> = [
      {
        referenceLevel: isBuy ? prevDay.dayLow : prevDay.dayHigh,
        referenceDateIst: prevDay.dateIst,
        idSuffix: '',
      },
    ];

    // Also include day-before-yesterday (D-2) if yesterday (D-1) did not already sweep that extreme.
    if (dayBeforePrev) {
      const isDayBeforeUnswept = isBuy
        ? dayBeforePrev.dayLow < prevDay.dayLow
        : dayBeforePrev.dayHigh > prevDay.dayHigh;
      if (isDayBeforeUnswept) {
        candidates.push({
          referenceLevel: isBuy ? dayBeforePrev.dayLow : dayBeforePrev.dayHigh,
          referenceDateIst: dayBeforePrev.dateIst,
          idSuffix: '-D2',
        });
      }
    }

    return candidates;
  }

  private evaluateDaySide(params: {
    indexKey: HistoricalIndexKey;
    symbol: string;
    dayGroups: TradingDayGroup[];
    dayIndex: number;
    side: LiquiditySweepSide;
    mode: SweepReferenceMode;
    referenceLevel: number;
    referenceDateIst: string | null;
    idSuffix?: string;
    cutoffTimeIst: string;
    maxRetestDays: number;
    stopLossPts: number;
    maxSweepDistancePts: number;
  }): HistoricalSweepSetup | null {
    const {
      indexKey,
      symbol,
      dayGroups,
      dayIndex,
      side,
      mode,
      referenceLevel,
      referenceDateIst,
      idSuffix = '',
      cutoffTimeIst,
      maxRetestDays,
      stopLossPts,
      maxSweepDistancePts,
    } = params;
    const day = dayGroups[dayIndex];

    const sweepIdx = day.candles.findIndex((c) => {
      if (!this.isCandleBeforeCutoff(c, cutoffTimeIst)) return false;
      return side === LiquiditySweepSide.BUY ? c.low < referenceLevel : c.high > referenceLevel;
    });

    if (sweepIdx === -1) {
      return null;
    }

    const sweepCandle = day.candles[sweepIdx];
    const baseId = `HIST-${day.dateIst.replace(/-/g, '')}-${indexKey}-${side}${idSuffix}`;
    const obMatch = this.findOrderBlockAndImpulse(
      day.candles,
      sweepIdx,
      side,
      referenceLevel,
      maxSweepDistancePts,
      cutoffTimeIst,
    );

    if (obMatch.breakoutExceeded) {
      // Price travelled past maxSweepDistancePts without reversing -> breakout, not a sweep.
      return null;
    }

    if (obMatch.obIdx === -1) {
      return {
        id: baseId,
        dateIst: day.dateIst,
        index: indexKey,
        symbol,
        side,
        referenceMode: mode,
        referenceDateIst,
        referenceLevel: roundPts(referenceLevel),
        sweepCandle: this.toSnapshot(sweepCandle),
        orderBlockCandle: null,
        impulseCandle: null,
        entryCandle: null,
        exitCandle: null,
        status: 'EXPIRED_CUTOFF',
        exitReason: null,
        entryPrice: null,
        stopLossPrice: null,
        exitPrice: null,
        entryDateIst: null,
        eodClosePrice: null,
        pnlPts: null,
        maxFavorableMovePts: null,
        maxAdverseMovePts: null,
        isWin: null,
      };
    }

    const obCandle = day.candles[obMatch.obIdx];
    const impulseCandle = day.candles[obMatch.impulseIdx];
    const entryPrice = side === LiquiditySweepSide.BUY ? obCandle.high : obCandle.low;
    const stopLossPrice =
      stopLossPts > 0
        ? roundPts(side === LiquiditySweepSide.BUY ? entryPrice - stopLossPts : entryPrice + stopLossPts)
        : null;
    const obInvalidationLevel = side === LiquiditySweepSide.BUY ? obCandle.low : obCandle.high;

    const retest = this.findPullbackEntry({
      dayGroups,
      startDayIndex: dayIndex,
      impulseIdx: obMatch.impulseIdx,
      side,
      entryLevel: entryPrice,
      obInvalidationLevel,
      cutoffTimeIst,
      maxRetestDays,
    });

    if (!retest) {
      return {
        id: baseId,
        dateIst: day.dateIst,
        index: indexKey,
        symbol,
        side,
        referenceMode: mode,
        referenceDateIst,
        referenceLevel: roundPts(referenceLevel),
        sweepCandle: this.toSnapshot(sweepCandle),
        orderBlockCandle: this.toSnapshot(obCandle),
        impulseCandle: this.toSnapshot(impulseCandle),
        entryCandle: null,
        exitCandle: null,
        status: 'NO_RETEST',
        exitReason: null,
        entryPrice: roundPts(entryPrice),
        stopLossPrice,
        exitPrice: null,
        entryDateIst: null,
        eodClosePrice: null,
        pnlPts: null,
        maxFavorableMovePts: null,
        maxAdverseMovePts: null,
        isWin: null,
      };
    }

    const entryDay = dayGroups[retest.entryDayIndex];
    const entryCandle = entryDay.candles[retest.entryCandleIdx];
    const outcome = this.simulateTradeOutcome({
      entryDayCandles: entryDay.candles,
      entryCandleIdx: retest.entryCandleIdx,
      side,
      entryPrice,
      stopLossPrice,
      stopLossPts,
    });

    return {
      id: baseId,
      dateIst: day.dateIst,
      index: indexKey,
      symbol,
      side,
      referenceMode: mode,
      referenceDateIst,
      referenceLevel: roundPts(referenceLevel),
      sweepCandle: this.toSnapshot(sweepCandle),
      orderBlockCandle: this.toSnapshot(obCandle),
      impulseCandle: this.toSnapshot(impulseCandle),
      entryCandle: this.toSnapshot(entryCandle),
      exitCandle: this.toSnapshot(outcome.exitCandle),
      status: outcome.status,
      exitReason: outcome.exitReason,
      entryPrice: roundPts(entryPrice),
      stopLossPrice,
      exitPrice: outcome.exitPrice,
      entryDateIst: entryDay.dateIst,
      eodClosePrice: outcome.eodClosePrice,
      pnlPts: outcome.pnlPts,
      maxFavorableMovePts: outcome.maxFavorableMovePts,
      maxAdverseMovePts: outcome.maxAdverseMovePts,
      isWin: outcome.pnlPts > 0,
    };
  }

  private toSnapshot(c: HistoricalCandle): CandleSnapshot {
    return {
      epoch: c.epoch,
      timeIst: `${c.timestampIST.slice(0, 10)} ${c.timestampIST.slice(11, 16)} IST`,
      open: roundPts(c.open),
      high: roundPts(c.high),
      low: roundPts(c.low),
      close: roundPts(c.close),
      isGreen: c.close > c.open,
      isRed: c.close < c.open,
    };
  }

  private buildSummary(
    totalDaysEvaluated: number,
    totalCandlesAnalyzed: number,
    setups: HistoricalSweepSetup[],
  ): HistoricalSweepBacktestSummary {
    const filled = setups.filter((s) => s.status === 'STOP_LOSS_HIT' || s.status === 'EOD_EXIT');
    const stopLossHits = setups.filter((s) => s.status === 'STOP_LOSS_HIT').length;
    const eodExits = setups.filter((s) => s.status === 'EOD_EXIT').length;
    const noRetestCount = setups.filter((s) => s.status === 'NO_RETEST').length;
    const expiredAtCutoff = setups.filter((s) => s.status === 'EXPIRED_CUTOFF').length;
    const impulsesConfirmed = filled.length + noRetestCount;
    const buySetups = setups.filter((s) => s.side === LiquiditySweepSide.BUY).length;
    const sellSetups = setups.filter((s) => s.side === LiquiditySweepSide.SELL).length;
    const winCount = filled.filter((s) => s.isWin === true).length;

    const totalPnlPts = filled.reduce((sum, s) => sum + (s.pnlPts ?? 0), 0);
    const totalMaxFav = filled.reduce((sum, s) => sum + (s.maxFavorableMovePts ?? 0), 0);
    const totalMaxAdv = filled.reduce((sum, s) => sum + (s.maxAdverseMovePts ?? 0), 0);
    const count = filled.length;

    return {
      totalDaysEvaluated,
      totalCandlesAnalyzed,
      totalSweepsTriggered: setups.length,
      impulsesConfirmed,
      entriesFilled: count,
      stopLossHits,
      eodExits,
      noRetestCount,
      expiredAtCutoff,
      buySetups,
      sellSetups,
      winCount,
      winRatePct: count > 0 ? roundPts((winCount / count) * 100) : 0,
      totalPnlPts: roundPts(totalPnlPts),
      avgMaxFavorablePts: count > 0 ? roundPts(totalMaxFav / count) : 0,
      avgMaxAdversePts: count > 0 ? roundPts(totalMaxAdv / count) : 0,
    };
  }
}
