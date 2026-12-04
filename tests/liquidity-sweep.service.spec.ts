import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { HistoricalDataService } from '../src/historical-data/historical-data.service';
import { LiquiditySweepService } from '../src/liquidity-sweep/liquidity-sweep.service';
import {
  HistoricalSweepIndex,
  SweepDirectionFilter,
  SweepReferenceMode,
} from '../src/liquidity-sweep/dto/liquidity-sweep.dto';

function istEpoch(dateStr: string, hh: number, mm: number): number {
  const h = String(hh).padStart(2, '0');
  const m = String(mm).padStart(2, '0');
  return Math.floor(new Date(`${dateStr}T${h}:${m}:00+05:30`).getTime() / 1000);
}

function makeCandle(dateStr: string, hh: number, mm: number, open: number, high: number, low: number, close: number) {
  const epoch = istEpoch(dateStr, hh, mm);
  return {
    epoch,
    timestampIST: HistoricalDataService.epochToIstString(epoch),
    open,
    high,
    low,
    close,
    volume: 1000,
  };
}

describe('LiquiditySweepService (Historic Data Backtest with 40-pt Sweep Limit & 12-pt SL)', () => {
  function createHarness(candlesByIndex: Record<string, any[]> = {}) {
    const mockHistoricalDataService: any = {
      getStatus: async (indexKey = 'NIFTY50') => {
        const list = candlesByIndex[indexKey] || [];
        return {
          storedInFirestore: list.length > 0,
          syncInProgress: false,
          sourceRepo: 'https://github.com/example',
          collection: `historical_candles/${indexKey}_5M`,
          metadata: list.length
            ? {
                symbol: indexKey === 'BANKNIFTY' ? 'BANK NIFTY' : 'NIFTY 50',
                totalCandles: list.length,
                firstMonth: '2025-10',
                lastMonth: '2025-11',
                months: ['2025-10', '2025-11'],
                updatedAt: '2025-11-30T10:00:00.000Z',
              }
            : null,
        };
      },
      getFiveMinCandles: async (indexKey: string, query: any) => {
        const list = candlesByIndex[indexKey] || [];
        return {
          success: true,
          symbol: indexKey === 'BANKNIFTY' ? 'BANK NIFTY' : 'NIFTY 50',
          timeframe: '5m',
          monthsRead: query?.fromMonth ? [query.fromMonth] : ['2025-11'],
          count: list.length,
          candles: list,
        };
      },
    };

    const service = new LiquiditySweepService(mockHistoricalDataService);
    return { service };
  }

  it('reports available historical datasets from HistoricalDataService', async () => {
    const { service } = createHarness({
      NIFTY50: [makeCandle('2025-11-03', 9, 15, 25700, 25740, 25660, 25690)],
    });

    const res = await service.getAvailableDatasets();
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.datasets.length, 2);
    assert.strictEqual(res.datasets[0].index, 'NIFTY50');
    assert.strictEqual(res.datasets[0].storedInFirestore, true);
    assert.strictEqual(res.datasets[1].index, 'BANKNIFTY');
    assert.strictEqual(res.datasets[1].storedInFirestore, false);
  });

  it('accepts NIFTY50 sweep within 40 pts and applies default 12-pt stop loss', async () => {
    // PDL = 25700. Sweep goes to 25668 (32 pts <= 40 pts limit).
    // OB = 25685 high -> Entry = 25685, SL = 25673 (-12 pts).
    // Next day fills at 25685, bounces +35 pts, then hits 25673 SL.
    const candles = [
      makeCandle('2025-10-31', 9, 15, 25800, 25850, 25700, 25740),

      makeCandle('2025-11-03', 9, 15, 25710, 25720, 25690, 25695), // sweeps 25700 by 10 pts
      makeCandle('2025-11-03', 9, 30, 25685, 25685, 25668, 25672), // red OB (H=25685, 32 pts below PDL)
      makeCandle('2025-11-03', 9, 35, 25673, 25715, 25670, 25712), // green impulse breaking 25685
      makeCandle('2025-11-03', 15, 25, 25720, 25735, 25705, 25725),

      makeCandle('2025-11-04', 10, 15, 25698, 25700, 25680, 25690), // fills BUY at 25685 (low 25680 > 25673 SL)
      makeCandle('2025-11-04', 10, 35, 25690, 25720, 25688, 25715), // +35 fav
      makeCandle('2025-11-04', 11, 30, 25682, 25684, 25665, 25668), // hits 25673 SL
      makeCandle('2025-11-04', 15, 25, 25600, 25610, 25590, 25595),
    ];

    const { service } = createHarness({ NIFTY50: candles });

    const res = await service.runHistoricalBacktest({
      index: HistoricalSweepIndex.NIFTY50,
      mode: SweepReferenceMode.PDH_PDL,
      side: SweepDirectionFilter.BUY,
      fromDate: '2025-11-03',
      toDate: '2025-11-03',
      maxRetestDays: 5,
    });

    assert.strictEqual(res.maxSweepDistancePts, 40);
    assert.strictEqual(res.stopLossPts, 12);
    assert.strictEqual(res.summary.stopLossHits, 1);
    assert.strictEqual(res.summary.totalPnlPts, -12);

    const setup = res.setups[0];
    assert.strictEqual(setup.status, 'STOP_LOSS_HIT');
    assert.strictEqual(setup.entryPrice, 25685);
    assert.strictEqual(setup.stopLossPrice, 25673);
    assert.strictEqual(setup.exitPrice, 25673);
    assert.strictEqual(setup.pnlPts, -12);
    assert.strictEqual(setup.maxFavorableMovePts, 35);
    assert.strictEqual(setup.maxAdverseMovePts, 12);
  });

  it('rejects NIFTY50 moves exceeding 40 pts past PDH/PDL as breakouts, not sweeps', async () => {
    // PDL = 25711.20. Low = 25645.50 (65.7 pts below PDL > 40 pts limit) -> rejected!
    const candles = [
      makeCandle('2025-10-31', 9, 15, 25900, 25953.75, 25711.2, 25732.55),
      makeCandle('2025-11-03', 9, 15, 25696.85, 25738.75, 25659.2, 25687.85), // 52 pts below PDL
      makeCandle('2025-11-03', 9, 30, 25677.7, 25677.7, 25645.5, 25666.95), // 65.7 pts below PDL
      makeCandle('2025-11-03', 9, 35, 25667.7, 25709.7, 25662.15, 25709.7),
      makeCandle('2025-11-04', 10, 15, 25697.9, 25698.0, 25673.9, 25683.95),
    ];

    const { service } = createHarness({ NIFTY50: candles });

    const defaultRes = await service.runHistoricalBacktest({
      index: HistoricalSweepIndex.NIFTY50,
      mode: SweepReferenceMode.PDH_PDL,
      side: SweepDirectionFilter.BUY,
      fromDate: '2025-11-03',
      toDate: '2025-11-03',
    });

    assert.strictEqual(defaultRes.maxSweepDistancePts, 40);
    assert.strictEqual(defaultRes.setups.length, 0);

    // Explicitly widening maxSweepDistancePts allows the deeper setup
    const wideRes = await service.runHistoricalBacktest({
      index: HistoricalSweepIndex.NIFTY50,
      mode: SweepReferenceMode.PDH_PDL,
      side: SweepDirectionFilter.BUY,
      fromDate: '2025-11-03',
      toDate: '2025-11-03',
      maxSweepDistancePts: 80,
    });
    assert.strictEqual(wideRes.setups.length, 1);
    assert.strictEqual(wideRes.setups[0].entryPrice, 25677.7);
  });

  it('defaults BANKNIFTY maxSweepDistancePts to 100 pts and exits EOD_CLOSE when SL is not hit', async () => {
    // PDH = 52000. Sweep goes to 52080 (+80 pts <= 100 pts BANKNIFTY default), reverses at 52040.
    const candles = [
      makeCandle('2025-11-03', 9, 15, 51800, 52000, 51750, 51900),
      makeCandle('2025-11-04', 9, 20, 51990, 52080, 52040, 52065), // green OB (L=52040 -> SL=52052)
      makeCandle('2025-11-04', 9, 25, 52065, 52070, 52010, 52015), // red impulse < 52040
      makeCandle('2025-11-04', 9, 40, 52020, 52045, 52015, 52025), // retest fills SELL at 52040 (H=52045 < 52052 SL)
      makeCandle('2025-11-04', 15, 25, 51960, 51970, 51930, 51940), // EOD 51940 -> +100 pts
    ];

    const { service } = createHarness({ BANKNIFTY: candles });

    const res = await service.runHistoricalBacktest({
      index: HistoricalSweepIndex.BANKNIFTY,
      mode: SweepReferenceMode.PDH_PDL,
      side: SweepDirectionFilter.SELL,
      fromDate: '2025-11-04',
      toDate: '2025-11-04',
    });

    assert.strictEqual(res.maxSweepDistancePts, 100);
    assert.strictEqual(res.summary.eodExits, 1);
    assert.strictEqual(res.setups[0].status, 'EOD_EXIT');
    assert.strictEqual(res.setups[0].pnlPts, 100);
  });

  it('supports CUSTOM_LEVEL, marks expired sweeps without impulse, and validates inputs', async () => {
    const candles = [
      makeCandle('2025-11-03', 14, 50, 52010, 52015, 51980, 51990), // 20 pts <= 100
      makeCandle('2025-11-03', 15, 0, 51990, 52040, 51985, 52035),
    ];
    const { service } = createHarness({ BANKNIFTY: candles });

    const res = await service.runHistoricalBacktest({
      index: HistoricalSweepIndex.BANKNIFTY,
      mode: SweepReferenceMode.CUSTOM_LEVEL,
      side: SweepDirectionFilter.BUY,
      customLevel: 52000,
    });

    assert.strictEqual(res.setups.length, 1);
    assert.strictEqual(res.setups[0].status, 'EXPIRED_CUTOFF');

    await assert.rejects(
      () =>
        service.runHistoricalBacktest({
          index: HistoricalSweepIndex.BANKNIFTY,
          mode: SweepReferenceMode.CUSTOM_LEVEL,
        }),
      BadRequestException,
    );

    await assert.rejects(
      () =>
        service.runHistoricalBacktest({
          index: HistoricalSweepIndex.NIFTY50,
          mode: SweepReferenceMode.PDH_PDL,
        }),
      NotFoundException,
    );
  });

  it('considers unswept day-before-yesterday (D-2) high/low in PDH_PDL mode and avoids duplicate same-OB triggers', async () => {
    // D-2 (2025-11-03): Low = 25700, High = 25950
    // D-1 (2025-11-04): Inside day -> Low = 25760 (> 25700), High = 25880 (< 25950)
    // D (2025-11-05):
    //   09:15 dips to 25690 (70 pts below D-1 25760 -> D-1 breakout rejected, only 10 pts below D-2 25700 -> valid D-2 BUY!)
    const candles = [
      makeCandle('2025-11-03', 9, 15, 25850, 25950, 25700, 25820),
      makeCandle('2025-11-04', 9, 15, 25800, 25880, 25760, 25810),
      makeCandle('2025-11-05', 9, 15, 25750, 25760, 25690, 25695), // sweeps D-1 by 70 (>40), sweeps D-2 by 10 (<=40)
      makeCandle('2025-11-05', 9, 20, 25695, 25708, 25692, 25694), // red OB (H=25708)
      makeCandle('2025-11-05', 9, 25, 25696, 25735, 25695, 25732), // green impulse > 25708
      makeCandle('2025-11-05', 10, 0, 25720, 25725, 25705, 25715), // retest fills at 25708
      makeCandle('2025-11-05', 15, 25, 25740, 25750, 25735, 25745), // EOD 25745 -> +37 pts
    ];

    const { service } = createHarness({ NIFTY50: candles });

    const res = await service.runHistoricalBacktest({
      index: HistoricalSweepIndex.NIFTY50,
      mode: SweepReferenceMode.PDH_PDL,
      side: SweepDirectionFilter.BUY,
      fromDate: '2025-11-05',
      toDate: '2025-11-05',
    });

    assert.strictEqual(res.setups.length, 1);
    assert.strictEqual(res.setups[0].referenceDateIst, '2025-11-03');
    assert.strictEqual(res.setups[0].referenceLevel, 25700);
    assert.strictEqual(res.setups[0].entryPrice, 25708);
    assert.strictEqual(res.setups[0].pnlPts, 37);
    assert.ok(res.setups[0].id.endsWith('-D2'));
  });

  it('ignores D-2 low/high when D-1 already swept it and deduplicates identical sweep+OB hits', async () => {
    // D-2 (2025-11-03): Low = 25720
    // D-1 (2025-11-04): Low = 25700 (already swept D-2's 25720) -> D-2 should NOT be used
    const candles = [
      makeCandle('2025-11-03', 9, 15, 25800, 25850, 25720, 25780),
      makeCandle('2025-11-04', 9, 15, 25770, 25820, 25700, 25750),
      makeCandle('2025-11-05', 9, 15, 25740, 25745, 25710, 25715), // dips below 25720 only, not 25700
      makeCandle('2025-11-05', 9, 20, 25715, 25718, 25705, 25708),
      makeCandle('2025-11-05', 9, 25, 25708, 25750, 25707, 25748),
      makeCandle('2025-11-05', 15, 25, 25740, 25755, 25735, 25750),
    ];

    const { service } = createHarness({ NIFTY50: candles });

    const res = await service.runHistoricalBacktest({
      index: HistoricalSweepIndex.NIFTY50,
      mode: SweepReferenceMode.PDH_PDL,
      side: SweepDirectionFilter.BUY,
      fromDate: '2025-11-05',
      toDate: '2025-11-05',
    });

    assert.strictEqual(res.setups.length, 0);
  });
});
