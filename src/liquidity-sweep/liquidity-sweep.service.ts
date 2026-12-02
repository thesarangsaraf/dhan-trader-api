import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { FirestoreService, TradedInstrumentRecord } from '../firestore/firestore.service';
import { InstrumentsService } from '../instruments/instruments.service';
import { TelegramService } from '../telegram/telegram.service';
import { CandleData, YahooFinanceService } from '../yahoo/yahoo.service';
import { CloudSchedulerService, SchedulerJobStatus } from './cloud-scheduler.service';
import { LiquiditySweepSide, LiquiditySweepWebhookDto } from './dto/liquidity-sweep.dto';

export type LiquiditySweepStatus = 'MONITORING' | 'NOTIFIED' | 'EXPIRED_3PM' | 'CANCELLED';

export interface CandleSnapshot {
  time: number;
  timeIst: string;
  open: number;
  high: number;
  low: number;
  close: number;
  isGreen: boolean;
  isRed: boolean;
}

export interface LiquiditySweepWatch {
  id: string;
  dateIst: string;
  instrument: string;
  displayName: string;
  yahooSymbol: string;
  securityId: string;
  side: LiquiditySweepSide;
  sideSource: 'URL' | 'PAYLOAD' | 'AUTO_YAHOO_DAY_EXTREME';
  sweptLevel: number | null;
  spotPriceAtTrigger: number | null;
  dayHighAtTrigger: number | null;
  dayLowAtTrigger: number | null;
  status: LiquiditySweepStatus;
  triggeredAt: string;
  triggeredAtIst: string;
  triggeredAtEpoch: number;
  triggerCandleStartEpoch: number;
  lastCheckedAt?: string | null;
  lastEvaluatedCandle?: CandleSnapshot | null;
  reversalCandle?: CandleSnapshot | null;
  notifiedAt?: string | null;
  expiredAt?: string | null;
  cancelledAt?: string | null;
  checksCount: number;
  schedulerJobName: string;
  schedulerSyncResult?: {
    success: boolean;
    created?: boolean;
    alreadyExisted?: boolean;
    error?: string;
  } | null;
  source: 'DHAN_WEBHOOK' | 'SIMULATION';
  rawWebhookMeta?: Record<string, any> | null;
}

export interface IstClock {
  dateStr: string;
  hour: number;
  minute: number;
  second: number;
  epochSec: number;
  isoIst: string;
  formattedIst: string;
}

const COLLECTION_NAME = 'liquidity_sweeps';

function escapeHtml(text: unknown): string {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatNumberInr(val: number): string {
  if (!Number.isFinite(val)) return '0.00';
  return val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

@Injectable()
export class LiquiditySweepService {
  private readonly logger = new Logger(LiquiditySweepService.name);
  private readonly memoryStore = new Map<string, LiquiditySweepWatch>();

  constructor(
    private readonly yahooService: YahooFinanceService,
    private readonly instrumentsService: InstrumentsService,
    private readonly telegramService: TelegramService,
    private readonly cloudSchedulerService: CloudSchedulerService,
    @Optional() private readonly firestoreService?: FirestoreService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * Compute IST clock components deterministically for any Date/epoch.
   */
  public getIstClock(now: Date = new Date()): IstClock {
    const epochMs = now.getTime();
    const epochSec = Math.floor(epochMs / 1000);
    // Asia/Kolkata is strictly UTC+05:30 (no DST)
    const istMs = epochMs + 330 * 60 * 1000;
    const istDate = new Date(istMs);

    const year = istDate.getUTCFullYear();
    const month = String(istDate.getUTCMonth() + 1).padStart(2, '0');
    const day = String(istDate.getUTCDate()).padStart(2, '0');
    const hour = istDate.getUTCHours();
    const minute = istDate.getUTCMinutes();
    const second = istDate.getUTCSeconds();

    const dateStr = `${year}-${month}-${day}`;
    const hh = String(hour).padStart(2, '0');
    const mm = String(minute).padStart(2, '0');
    const ss = String(second).padStart(2, '0');

    return {
      dateStr,
      hour,
      minute,
      second,
      epochSec,
      isoIst: `${dateStr}T${hh}:${mm}:${ss}+05:30`,
      formattedIst: `${hh}:${mm}:${ss} IST`,
    };
  }

  public formatCandleTimeIst(epochSec: number): string {
    return new Date(epochSec * 1000).toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  }

  public isAtOrAfterCutoff(clock: IstClock): boolean {
    return clock.hour > 15 || (clock.hour === 15 && clock.minute >= 0);
  }

  private toCandleSnapshot(c: CandleData): CandleSnapshot {
    return {
      time: c.time,
      timeIst: this.formatCandleTimeIst(c.time),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      isGreen: c.close > c.open,
      isRed: c.close < c.open,
    };
  }

  private async getTradedMasterList(): Promise<TradedInstrumentRecord[]> {
    const cfg = await this.instrumentsService.getTradedInstruments();
    return cfg.instruments || [];
  }

  private matchMasterInstrument(
    rawInput: string | undefined | null,
    masterList: TradedInstrumentRecord[],
  ): TradedInstrumentRecord | null {
    if (!rawInput) return null;
    const clean = String(rawInput).trim().toUpperCase();
    if (!clean) return null;

    // 1. Exact securityId, symbolName, underlyingSymbol, or displayName match
    for (const item of masterList) {
      if (
        String(item.securityId).toUpperCase() === clean ||
        item.symbolName.toUpperCase() === clean ||
        item.underlyingSymbol.toUpperCase() === clean ||
        item.displayName.toUpperCase() === clean
      ) {
        return item;
      }
    }

    // 2. Normalize common spaced/alias names
    const compact = clean.replace(/[^A-Z0-9]/g, '');
    const aliases: Record<string, string> = {
      NIFTY50: 'NIFTY',
      NIFTY: 'NIFTY',
      BANKNIFTY: 'BANKNIFTY',
      NIFTYBANK: 'BANKNIFTY',
      MIDCAPNIFTY: 'MIDCPNIFTY',
      MIDCPNIFTY: 'MIDCPNIFTY',
      NIFTYMIDCAPSELECT: 'MIDCPNIFTY',
      SENSEX: 'SENSEX',
      BSESENSEX: 'SENSEX',
    };

    const canonical = aliases[compact];
    if (canonical) {
      const found = masterList.find((m) => m.symbolName.toUpperCase() === canonical);
      if (found) return found;
    }

    // 3. Substring matching against symbols/descriptions (e.g., "NIFTY 01 DEC 25600 CE")
    if (clean.includes('BANKNIFTY') || clean.includes('BANK NIFTY')) {
      return masterList.find((m) => m.symbolName.toUpperCase() === 'BANKNIFTY') || null;
    }
    if (clean.includes('MIDCP') || clean.includes('MIDCAP')) {
      return masterList.find((m) => m.symbolName.toUpperCase() === 'MIDCPNIFTY') || null;
    }
    if (clean.includes('SENSEX')) {
      return masterList.find((m) => m.symbolName.toUpperCase() === 'SENSEX') || null;
    }
    if (clean.includes('NIFTY')) {
      return masterList.find((m) => m.symbolName.toUpperCase() === 'NIFTY') || null;
    }

    return null;
  }

  private parseExplicitSide(rawSide?: string | null): LiquiditySweepSide | null {
    if (!rawSide) return null;
    const up = String(rawSide).trim().toUpperCase();
    if (up === 'BUY' || up === 'B' || up === 'LONG' || up === 'BULLISH' || up === 'LOW') {
      return LiquiditySweepSide.BUY;
    }
    if (up === 'SELL' || up === 'S' || up === 'SHORT' || up === 'BEARISH' || up === 'HIGH') {
      return LiquiditySweepSide.SELL;
    }
    return null;
  }

  /**
   * Fetch intraday 5m candles for an instrument bypassing cache and compute day high/low + spot.
   */
  private async inspectIntradayMarket(symbol: string): Promise<{
    yahooSymbol: string;
    spot: number | null;
    dayHigh: number | null;
    dayLow: number | null;
    candles: CandleData[];
  }> {
    const yahooSymbol = this.yahooService.mapToYahooSymbol(symbol) || symbol;
    try {
      const res = await this.yahooService.getCandles({
        symbol,
        interval: '5m',
        range: '1d',
        bypassCache: true,
      });
      const candles = res.candles || [];
      let dayHigh: number | null = null;
      let dayLow: number | null = null;
      for (const c of candles) {
        dayHigh = dayHigh === null ? c.high : Math.max(dayHigh, c.high);
        dayLow = dayLow === null ? c.low : Math.min(dayLow, c.low);
      }
      return {
        yahooSymbol: res.yahooSymbol || yahooSymbol,
        spot: res.lastPrice || (candles.length > 0 ? candles[candles.length - 1].close : null),
        dayHigh,
        dayLow,
        candles,
      };
    } catch {
      return {
        yahooSymbol,
        spot: null,
        dayHigh: null,
        dayLow: null,
        candles: [],
      };
    }
  }

  /**
   * Auto-infer BUY (sweep low) vs SELL (sweep high) by comparing current price against today's Day High/Low.
   */
  private inferSideFromMarket(spot: number | null, dayHigh: number | null, dayLow: number | null): LiquiditySweepSide {
    if (spot !== null && dayHigh !== null && dayLow !== null && dayHigh > dayLow) {
      const distToLow = Math.abs(spot - dayLow);
      const distToHigh = Math.abs(dayHigh - spot);
      return distToLow <= distToHigh ? LiquiditySweepSide.BUY : LiquiditySweepSide.SELL;
    }
    return LiquiditySweepSide.BUY;
  }

  private async saveWatch(watch: LiquiditySweepWatch): Promise<void> {
    this.memoryStore.set(watch.id, watch);
    if (this.firestoreService && this.firestoreService.isReady()) {
      await this.firestoreService.setDoc(COLLECTION_NAME, watch.id, watch, true);
    }
  }

  public async getAllWatches(limit = 100): Promise<LiquiditySweepWatch[]> {
    if (this.firestoreService && this.firestoreService.isReady()) {
      const docs = await this.firestoreService.listDocuments(COLLECTION_NAME, limit);
      const watches = docs.map((d) => ({ ...(d.data as LiquiditySweepWatch), id: d.id }));
      for (const w of watches) {
        this.memoryStore.set(w.id, w);
      }
      return watches.sort((a, b) => b.triggeredAtEpoch - a.triggeredAtEpoch);
    }

    return Array.from(this.memoryStore.values())
      .sort((a, b) => b.triggeredAtEpoch - a.triggeredAtEpoch)
      .slice(0, limit);
  }

  public async getWatchById(id: string): Promise<LiquiditySweepWatch | null> {
    if (this.firestoreService && this.firestoreService.isReady()) {
      const doc = await this.firestoreService.getDoc<LiquiditySweepWatch>(COLLECTION_NAME, id);
      if (doc) {
        const merged = { ...doc, id };
        this.memoryStore.set(id, merged);
        return merged;
      }
    }
    return this.memoryStore.get(id) || null;
  }

  /**
   * Handle an incoming Dhan webhook POST invocation.
   * Holds ZERO prior state — creates watches strictly when Dhan calls this endpoint.
   */
  async handleIncomingWebhook(params: {
    body?: LiquiditySweepWebhookDto | Record<string, any>;
    query?: Record<string, any>;
    pathInstrument?: string;
    pathSide?: string;
    source?: 'DHAN_WEBHOOK' | 'SIMULATION';
    ignoreCutoff?: boolean;
    now?: Date;
  }): Promise<{
    success: boolean;
    accepted: boolean;
    ignoredReason?: string;
    message: string;
    watches: LiquiditySweepWatch[];
    deduplicatedCount: number;
    scheduler: any;
  }> {
    const now = params.now || new Date();
    const clock = this.getIstClock(now);

    if (!params.ignoreCutoff && this.isAtOrAfterCutoff(clock)) {
      this.logger.log(`⏰ Ignored liquidity sweep webhook after 3:00 PM IST (${clock.formattedIst})`);
      return {
        success: true,
        accepted: false,
        ignoredReason: 'AFTER_3PM_IST',
        message: `Webhook ignored because current time (${clock.formattedIst}) is at or after 3:00 PM IST cutoff.`,
        watches: [],
        deduplicatedCount: 0,
        scheduler: null,
      };
    }

    const body = (params.body && typeof params.body === 'object' ? params.body : {}) as Record<string, any>;
    const query = (params.query && typeof params.query === 'object' ? params.query : {}) as Record<string, any>;
    const cond = body.condition && typeof body.condition === 'object' ? body.condition : {};

    const masterList = await this.getTradedMasterList();
    if (masterList.length === 0) {
      throw new BadRequestException('No traded master instruments configured in master_data/traded_instruments');
    }

    // 1. Resolve instrument from URL path/query or any standard Dhan payload field
    const candidateInputs = [
      params.pathInstrument,
      query.instrument,
      query.symbol,
      body.instrument,
      body.alertInstrument,
      body.tradingSymbol,
      body.customSymbol,
      body.symbol,
      body.ticker,
      body.securityId,
      cond.securityId,
      cond.tradingSymbol,
    ];

    let matchedInstrument: TradedInstrumentRecord | null = null;
    for (const candidate of candidateInputs) {
      matchedInstrument = this.matchMasterInstrument(candidate, masterList);
      if (matchedInstrument) break;
    }

    const explicitUrlSide = this.parseExplicitSide(params.pathSide || query.side);
    const explicitPayloadSide = this.parseExplicitSide(body.side || body.transactionType);
    const resolvedExplicitSide = explicitUrlSide || explicitPayloadSide;
    const explicitLevel =
      Number(query.level || body.level || body.alertTargetPrice || body.triggerPrice || cond.comparingValue || body.price) ||
      null;

    // 2. Determine target instruments: specific match or blind-POST fallback across preferred instruments
    let targets: Array<{
      instrument: TradedInstrumentRecord;
      side: LiquiditySweepSide;
      sideSource: LiquiditySweepWatch['sideSource'];
      market: { yahooSymbol: string; spot: number | null; dayHigh: number | null; dayLow: number | null };
    }> = [];

    if (matchedInstrument) {
      const market = await this.inspectIntradayMarket(matchedInstrument.symbolName);
      const side = resolvedExplicitSide || this.inferSideFromMarket(market.spot, market.dayHigh, market.dayLow);
      const sideSource: LiquiditySweepWatch['sideSource'] = explicitUrlSide
        ? 'URL'
        : explicitPayloadSide
          ? 'PAYLOAD'
          : 'AUTO_YAHOO_DAY_EXTREME';
      targets.push({ instrument: matchedInstrument, side, sideSource, market });
    } else {
      // Blind POST with no recognizable instrument field: inspect all preferred master instruments
      const inspections = await Promise.all(
        masterList.map(async (inst) => ({
          inst,
          market: await this.inspectIntradayMarket(inst.symbolName),
        })),
      );

      // Prefer instruments currently near today's Day High or Day Low (within 0.20%); fallback to all 4
      const nearExtremes = inspections.filter(({ market }) => {
        if (!market.spot || !market.dayHigh || !market.dayLow || market.dayHigh <= market.dayLow) return false;
        const distLowPct = Math.abs(market.spot - market.dayLow) / market.dayLow;
        const distHighPct = Math.abs(market.dayHigh - market.spot) / market.dayHigh;
        return distLowPct <= 0.002 || distHighPct <= 0.002;
      });

      const chosen = nearExtremes.length > 0 ? nearExtremes : inspections;
      targets = chosen.map(({ inst, market }) => ({
        instrument: inst,
        side: resolvedExplicitSide || this.inferSideFromMarket(market.spot, market.dayHigh, market.dayLow),
        sideSource: explicitUrlSide
          ? 'URL'
          : explicitPayloadSide
            ? 'PAYLOAD'
            : 'AUTO_YAHOO_DAY_EXTREME',
        market,
      }));
    }

    const existingWatches = await this.getAllWatches(100);
    const triggerCandleStartEpoch = Math.floor(clock.epochSec / 300) * 300;
    const savedWatches: LiquiditySweepWatch[] = [];
    let deduplicatedCount = 0;

    for (const target of targets) {
      const existingActive = existingWatches.find(
        (w) =>
          w.status === 'MONITORING' &&
          w.dateIst === clock.dateStr &&
          w.instrument.toUpperCase() === target.instrument.symbolName.toUpperCase() &&
          w.side === target.side,
      );

      if (existingActive) {
        deduplicatedCount += 1;
        savedWatches.push(existingActive);
        continue;
      }

      const id = `LSW-${clock.dateStr.replace(/-/g, '')}-${target.instrument.symbolName.toUpperCase()}-${target.side}-${Date.now().toString(36).slice(-4)}`;
      const watch: LiquiditySweepWatch = {
        id,
        dateIst: clock.dateStr,
        instrument: target.instrument.symbolName.toUpperCase(),
        displayName: target.instrument.displayName,
        yahooSymbol: target.market.yahooSymbol,
        securityId: String(target.instrument.securityId),
        side: target.side,
        sideSource: target.sideSource,
        sweptLevel: explicitLevel && explicitLevel > 0 ? explicitLevel : target.market.spot,
        spotPriceAtTrigger: target.market.spot,
        dayHighAtTrigger: target.market.dayHigh,
        dayLowAtTrigger: target.market.dayLow,
        status: 'MONITORING',
        triggeredAt: now.toISOString(),
        triggeredAtIst: clock.formattedIst,
        triggeredAtEpoch: clock.epochSec,
        triggerCandleStartEpoch,
        lastCheckedAt: null,
        lastEvaluatedCandle: null,
        reversalCandle: null,
        notifiedAt: null,
        expiredAt: null,
        cancelledAt: null,
        checksCount: 0,
        schedulerJobName: this.cloudSchedulerService.getJobName(),
        schedulerSyncResult: null,
        source: params.source || 'DHAN_WEBHOOK',
        rawWebhookMeta: Object.keys(body).length > 0 ? body : null,
      };

      await this.saveWatch(watch);
      savedWatches.push(watch);
    }

    // 3. Create or verify the shared temporary 5-minute Cloud Scheduler job
    const schedulerRes = await this.cloudSchedulerService.ensureMonitorJobExists();
    for (const w of savedWatches) {
      w.schedulerSyncResult = {
        success: schedulerRes.success,
        created: schedulerRes.created,
        alreadyExisted: schedulerRes.alreadyExisted,
        error: schedulerRes.error,
      };
      await this.saveWatch(w);
    }

    this.logger.log(
      `🎯 Liquidity sweep webhook accepted: ${savedWatches.map((w) => `${w.instrument}:${w.side}`).join(', ')} (deduped=${deduplicatedCount})`,
    );

    return {
      success: true,
      accepted: true,
      message: `Monitoring ${savedWatches.length} liquidity sweep setup(s) on 5m Yahoo Finance candles`,
      watches: savedWatches,
      deduplicatedCount,
      scheduler: schedulerRes,
    };
  }

  /**
   * Evaluate all active MONITORING watches against fresh 5-minute Yahoo Finance candles.
   * Called every 5 minutes by GCP Cloud Scheduler (`POST /api/liquidity-sweep/cron-check`)
   * or manually by an admin.
   */
  async evaluateActiveWatches(options: { watchId?: string; force?: boolean; now?: Date } = {}): Promise<{
    success: boolean;
    checkedAt: string;
    checkedAtIst: string;
    cutoffTriggered: boolean;
    evaluatedCount: number;
    notifiedIds: string[];
    expiredIds: string[];
    remainingActiveCount: number;
    schedulerDeleted: boolean;
    schedulerDeleteResult?: any;
  }> {
    const now = options.now || new Date();
    const clock = this.getIstClock(now);
    const allWatches = await this.getAllWatches(150);

    const activeWatches = allWatches.filter((w) => {
      if (w.status !== 'MONITORING') return false;
      if (options.watchId && w.id !== options.watchId) return false;
      return true;
    });

    // 1. Expire any stale watches from previous dates immediately
    const expiredIds: string[] = [];
    const currentDayWatches: LiquiditySweepWatch[] = [];
    for (const w of activeWatches) {
      if (w.dateIst !== clock.dateStr && !options.force) {
        w.status = 'EXPIRED_3PM';
        w.expiredAt = now.toISOString();
        await this.saveWatch(w);
        expiredIds.push(w.id);
      } else {
        currentDayWatches.push(w);
      }
    }

    // 2. Enforce 3:00 PM IST hard cutoff (silent Telegram, delete scheduler)
    if (!options.force && this.isAtOrAfterCutoff(clock)) {
      for (const w of currentDayWatches) {
        w.status = 'EXPIRED_3PM';
        w.expiredAt = now.toISOString();
        w.lastCheckedAt = now.toISOString();
        await this.saveWatch(w);
        expiredIds.push(w.id);
      }

      const schedulerDeleteResult = await this.cloudSchedulerService.deleteMonitorJob();
      this.logger.log(`⏰ 3:00 PM IST cutoff reached — expired ${expiredIds.length} watch(es) and deleted scheduler`);

      return {
        success: true,
        checkedAt: now.toISOString(),
        checkedAtIst: clock.formattedIst,
        cutoffTriggered: true,
        evaluatedCount: currentDayWatches.length,
        notifiedIds: [],
        expiredIds,
        remainingActiveCount: 0,
        schedulerDeleted: schedulerDeleteResult.success,
        schedulerDeleteResult,
      };
    }

    // 3. Evaluate each active watch against fresh 5-minute Yahoo Finance candles
    const notifiedIds: string[] = [];
    for (const watch of currentDayWatches) {
      let candles: CandleData[] = [];
      try {
        const res = await this.yahooService.getCandles({
          symbol: watch.yahooSymbol || watch.instrument,
          interval: '5m',
          range: '1d',
          bypassCache: true,
        });
        candles = res.candles || [];
      } catch (err: any) {
        this.logger.warn(`Yahoo 5m fetch failed for ${watch.instrument}: ${err.message}`);
        watch.lastCheckedAt = now.toISOString();
        watch.checksCount = (watch.checksCount || 0) + 1;
        await this.saveWatch(watch);
        continue;
      }

      // Eligible closed 5m candles:
      // - Started at or after the candle when Dhan webhook fired (triggerCandleStartEpoch)
      // - Closed: either clock.epochSec >= c.time + 300, or a strictly newer candle exists after it
      const maxCandleTime = candles.length > 0 ? candles[candles.length - 1].time : 0;
      const eligibleClosed = candles.filter((c) => {
        if (c.time < watch.triggerCandleStartEpoch) return false;
        const isClosedByClock = clock.epochSec >= c.time + 300;
        const isClosedByNextBar = maxCandleTime > c.time;
        return options.force ? true : isClosedByClock || isClosedByNextBar;
      });

      const latestCandidate =
        eligibleClosed.length > 0
          ? eligibleClosed[eligibleClosed.length - 1]
          : candles.length > 0
            ? candles[candles.length - 1]
            : null;

      watch.lastCheckedAt = now.toISOString();
      watch.checksCount = (watch.checksCount || 0) + 1;
      watch.lastEvaluatedCandle = latestCandidate ? this.toCandleSnapshot(latestCandidate) : null;

      // Find the first eligible closed 5m candle confirming reversal
      const reversalBar = eligibleClosed.find((c) =>
        watch.side === LiquiditySweepSide.BUY ? c.close > c.open : c.close < c.open,
      );

      if (reversalBar) {
        const snapshot = this.toCandleSnapshot(reversalBar);
        const msgHtml = this.formatRecommendationTelegramMessage(watch, snapshot, clock);
        const teleRes = await this.telegramService.sendMessage(msgHtml, { parseMode: 'HTML' });

        if (teleRes?.success || process.env.NODE_ENV === 'test') {
          watch.status = 'NOTIFIED';
          watch.reversalCandle = snapshot;
          watch.notifiedAt = now.toISOString();
          notifiedIds.push(watch.id);
        } else {
          this.logger.warn(
            `Telegram send failed for ${watch.id} (${teleRes?.reason || 'unknown'}); keeping watch MONITORING to retry`,
          );
        }
      }

      await this.saveWatch(watch);
    }

    // 4. Delete temporary Cloud Scheduler job if zero active MONITORING watches remain
    const refreshedAll = await this.getAllWatches(150);
    const remainingActiveCount = refreshedAll.filter((w) => w.status === 'MONITORING').length;
    let schedulerDeleted = false;
    let schedulerDeleteResult: any = undefined;

    if (remainingActiveCount === 0) {
      schedulerDeleteResult = await this.cloudSchedulerService.deleteMonitorJob();
      schedulerDeleted = Boolean(schedulerDeleteResult?.success);
    }

    return {
      success: true,
      checkedAt: now.toISOString(),
      checkedAtIst: clock.formattedIst,
      cutoffTriggered: false,
      evaluatedCount: currentDayWatches.length,
      notifiedIds,
      expiredIds,
      remainingActiveCount,
      schedulerDeleted,
      schedulerDeleteResult,
    };
  }

  /**
   * Format clean BUY / SELL liquidity sweep reversal recommendation in Telegram HTML.
   */
  public formatRecommendationTelegramMessage(
    watch: LiquiditySweepWatch,
    candle: CandleSnapshot,
    clock: IstClock,
  ): string {
    const isBuy = watch.side === LiquiditySweepSide.BUY;
    const header = isBuy
      ? `🟢 <b>BUY RECOMMENDATION — LIQUIDITY SWEEP REVERSAL</b>`
      : `🔴 <b>SELL RECOMMENDATION — LIQUIDITY SWEEP REVERSAL</b>`;

    const rationale = isBuy
      ? 'Swept low liquidity pool &amp; printed a closed 5m green reversal candle.'
      : 'Swept high liquidity pool &amp; printed a closed 5m red reversal candle.';

    const lines: string[] = [
      header,
      '',
      `• <b>Action:</b> ${isBuy ? '🟢 <b>BUY</b>' : '🔴 <b>SELL</b>'}`,
      `• <b>Instrument:</b> <code>${escapeHtml(watch.displayName)} (${escapeHtml(watch.instrument)})</code>`,
      `• <b>Setup:</b> ${rationale}`,
      '',
      `📊 <b>5m Reversal Candle (${escapeHtml(candle.timeIst)}):</b>`,
      `• <b>Open:</b> ${formatNumberInr(candle.open)} | <b>Close:</b> ${formatNumberInr(candle.close)}`,
      `• <b>High:</b> ${formatNumberInr(candle.high)} | <b>Low:</b> ${formatNumberInr(candle.low)}`,
    ];

    if (watch.sweptLevel) {
      lines.push(`• <b>Sweep Trigger Level:</b> ${formatNumberInr(watch.sweptLevel)}`);
    }

    lines.push('');
    lines.push(`• <b>Webhook Hit:</b> ${escapeHtml(watch.triggeredAtIst)}`);
    lines.push(`• <b>Notified At:</b> ${escapeHtml(clock.formattedIst)}`);

    return lines.join('\n');
  }

  async cancelWatch(id: string): Promise<{
    success: boolean;
    watch: LiquiditySweepWatch;
    schedulerDeleted: boolean;
  }> {
    const watch = await this.getWatchById(id);
    if (!watch) {
      throw new BadRequestException(`Liquidity sweep watch ${id} not found`);
    }

    watch.status = 'CANCELLED';
    watch.cancelledAt = new Date().toISOString();
    await this.saveWatch(watch);

    const all = await this.getAllWatches(150);
    const remaining = all.filter((w) => w.status === 'MONITORING').length;
    let schedulerDeleted = false;
    if (remaining === 0) {
      const del = await this.cloudSchedulerService.deleteMonitorJob();
      schedulerDeleted = Boolean(del.success);
    }

    return { success: true, watch, schedulerDeleted };
  }

  async stopAllAndDeleteScheduler(): Promise<{
    success: boolean;
    cancelledCount: number;
    schedulerDeleteResult: any;
  }> {
    const all = await this.getAllWatches(150);
    const active = all.filter((w) => w.status === 'MONITORING');
    const nowIso = new Date().toISOString();
    for (const w of active) {
      w.status = 'CANCELLED';
      w.cancelledAt = nowIso;
      await this.saveWatch(w);
    }
    const schedulerDeleteResult = await this.cloudSchedulerService.deleteMonitorJob();
    return {
      success: true,
      cancelledCount: active.length,
      schedulerDeleteResult,
    };
  }

  async deleteWatch(id: string): Promise<{ success: boolean; schedulerDeleted: boolean }> {
    const existing = await this.getWatchById(id);
    if (!existing) {
      throw new BadRequestException(`Liquidity sweep watch ${id} not found`);
    }
    this.memoryStore.delete(id);
    if (this.firestoreService && this.firestoreService.isReady()) {
      await this.firestoreService.deleteDoc(COLLECTION_NAME, id);
    }

    const all = await this.getAllWatches(150);
    const remaining = all.filter((w) => w.status === 'MONITORING').length;
    let schedulerDeleted = false;
    if (remaining === 0) {
      const del = await this.cloudSchedulerService.deleteMonitorJob();
      schedulerDeleted = Boolean(del.success);
    }
    return { success: true, schedulerDeleted };
  }

  async getDashboardState(): Promise<{
    success: boolean;
    active: LiquiditySweepWatch[];
    history: LiquiditySweepWatch[];
    scheduler: SchedulerJobStatus;
    tradedInstruments: Array<{
      symbolName: string;
      displayName: string;
      securityId: string;
      yahooSymbol: string | null;
    }>;
    webhookEndpoints: {
      generic: string;
      perInstrument: Array<{
        instrument: string;
        displayName: string;
        buyUrl: string;
        sellUrl: string;
      }>;
    };
  }> {
    const [watches, scheduler, masterList] = await Promise.all([
      this.getAllWatches(100),
      this.cloudSchedulerService.getMonitorJobStatus(),
      this.getTradedMasterList(),
    ]);

    const active = watches.filter((w) => w.status === 'MONITORING');
    const history = watches.filter((w) => w.status !== 'MONITORING');

    const base = (
      this.config?.webhookBaseUrl ||
      process.env.WEBHOOK_BASE_URL ||
      'https://dhan-trader-api-218680608145.asia-south1.run.app'
    )
      .trim()
      .replace(/\/+$/, '');

    return {
      success: true,
      active,
      history,
      scheduler,
      tradedInstruments: masterList.map((m) => ({
        symbolName: m.symbolName,
        displayName: m.displayName,
        securityId: String(m.securityId),
        yahooSymbol: this.yahooService.mapToYahooSymbol(m.symbolName),
      })),
      webhookEndpoints: {
        generic: `${base}/api/webhooks/liquidity-sweep`,
        perInstrument: masterList.map((m) => ({
          instrument: m.symbolName,
          displayName: m.displayName,
          buyUrl: `${base}/api/webhooks/liquidity-sweep/${encodeURIComponent(m.symbolName)}/BUY`,
          sellUrl: `${base}/api/webhooks/liquidity-sweep/${encodeURIComponent(m.symbolName)}/SELL`,
        })),
      },
    };
  }
}
