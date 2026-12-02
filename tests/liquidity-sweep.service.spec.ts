import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { LiquiditySweepService } from '../src/liquidity-sweep/liquidity-sweep.service';
import { LiquiditySweepSide } from '../src/liquidity-sweep/dto/liquidity-sweep.dto';

function makeIstDate(dateStr: string, hh: number, mm: number, ss = 0): Date {
  const h = String(hh).padStart(2, '0');
  const m = String(mm).padStart(2, '0');
  const s = String(ss).padStart(2, '0');
  return new Date(`${dateStr}T${h}:${m}:${s}+05:30`);
}

describe('LiquiditySweepService', () => {
  const masterInstruments = [
    { symbolName: 'NIFTY', displayName: 'Nifty 50', underlyingSymbol: 'NIFTY', securityId: '13' },
    { symbolName: 'BANKNIFTY', displayName: 'Nifty Bank', underlyingSymbol: 'BANKNIFTY', securityId: '25' },
    { symbolName: 'MIDCPNIFTY', displayName: 'Nifty Midcap Select', underlyingSymbol: 'MIDCPNIFTY', securityId: '442' },
    { symbolName: 'SENSEX', displayName: 'Sensex', underlyingSymbol: 'SENSEX', securityId: '51' },
  ];

  function createHarness() {
    const sentMessages: string[] = [];
    let ensureCalls = 0;
    let deleteCalls = 0;
    const candlesBySymbol: Record<string, any[]> = {};

    const mockYahoo: any = {
      mapToYahooSymbol: (sym: string) => {
        const up = sym.toUpperCase();
        if (up === 'NIFTY') return '^NSEI';
        if (up === 'BANKNIFTY') return '^NSEBANK';
        if (up === 'MIDCPNIFTY') return 'NIFTY_MID_SELECT.NS';
        if (up === 'SENSEX') return '^BSESN';
        return sym;
      },
      getCandles: async (opts: { symbol: string; bypassCache?: boolean }) => {
        assert.strictEqual(opts.bypassCache, true, 'Liquidity sweep must bypass Yahoo candle cache');
        const list = candlesBySymbol[opts.symbol] || candlesBySymbol['NIFTY'] || [];
        return {
          symbol: opts.symbol,
          yahooSymbol: mockYahoo.mapToYahooSymbol(opts.symbol),
          interval: '5m',
          range: '1d',
          lastPrice: list.length > 0 ? list[list.length - 1].close : 25500,
          candles: list,
        };
      },
    };

    const mockInstruments: any = {
      getTradedInstruments: async () => ({ instruments: masterInstruments }),
    };

    const mockTelegram: any = {
      sendMessage: async (text: string) => {
        sentMessages.push(text);
        return { success: true };
      },
    };

    const mockScheduler: any = {
      getJobName: () => 'projects/dhan-trader-514002/locations/asia-south1/jobs/liquidity-sweep-monitor',
      ensureMonitorJobExists: async () => {
        ensureCalls += 1;
        return {
          success: true,
          created: ensureCalls === 1,
          alreadyExisted: ensureCalls > 1,
          jobName: mockScheduler.getJobName(),
        };
      },
      deleteMonitorJob: async () => {
        deleteCalls += 1;
        return {
          success: true,
          deleted: true,
          alreadyDeleted: false,
          jobName: mockScheduler.getJobName(),
        };
      },
      getMonitorJobStatus: async () => ({
        jobId: 'liquidity-sweep-monitor',
        jobName: mockScheduler.getJobName(),
        exists: ensureCalls > deleteCalls,
        state: ensureCalls > deleteCalls ? 'ENABLED' : 'NOT_FOUND',
        schedule: '1-56/5 9-15 * * 1-5',
        timeZone: 'Asia/Kolkata',
        targetUrl: 'https://example.run.app/api/liquidity-sweep/cron-check',
        checkedAt: new Date().toISOString(),
      }),
    };

    const service = new LiquiditySweepService(
      mockYahoo,
      mockInstruments,
      mockTelegram,
      mockScheduler,
    );

    return {
      service,
      sentMessages,
      candlesBySymbol,
      getEnsureCalls: () => ensureCalls,
      getDeleteCalls: () => deleteCalls,
    };
  }

  it('ignores incoming webhooks at or after 3:00 PM IST without creating watches or scheduler', async () => {
    const { service, getEnsureCalls } = createHarness();
    const after3pm = makeIstDate('2026-11-27', 15, 0, 5);

    const res = await service.handleIncomingWebhook({
      body: { tradingSymbol: 'NIFTY', transactionType: 'BUY' },
      now: after3pm,
    });

    assert.strictEqual(res.accepted, false);
    assert.strictEqual(res.ignoredReason, 'AFTER_3PM_IST');
    assert.strictEqual(res.watches.length, 0);
    assert.strictEqual(getEnsureCalls(), 0);
  });

  it('resolves instrument from Dhan payload securityId, auto-infers BUY near Day Low, and notifies on immediate 5m green candle', async () => {
    const { service, sentMessages, candlesBySymbol, getEnsureCalls, getDeleteCalls } = createHarness();

    const t1010 = Math.floor(makeIstDate('2026-11-27', 10, 10).getTime() / 1000);
    const t1015 = Math.floor(makeIstDate('2026-11-27', 10, 15).getTime() / 1000);

    // At 10:12 AM IST, spot is near day low (25405 vs low 25400 / high 25650) => infers BUY
    candlesBySymbol['NIFTY'] = [
      { time: t1010, open: 25450, high: 25460, low: 25400, close: 25405, volume: 100 },
    ];
    candlesBySymbol['^NSEI'] = candlesBySymbol['NIFTY'];

    const webhookTime = makeIstDate('2026-11-27', 10, 12);
    const hookRes = await service.handleIncomingWebhook({
      body: { securityId: '13', triggerPrice: 25402 },
      now: webhookTime,
    });

    assert.strictEqual(hookRes.accepted, true);
    assert.strictEqual(hookRes.watches.length, 1);
    assert.strictEqual(hookRes.watches[0].instrument, 'NIFTY');
    assert.strictEqual(hookRes.watches[0].side, LiquiditySweepSide.BUY);
    assert.strictEqual(hookRes.watches[0].sideSource, 'AUTO_YAHOO_DAY_EXTREME');
    assert.strictEqual(getEnsureCalls(), 1);

    // At 10:16 AM IST, the 10:10-10:15 candle closed green (25405 -> 25445)
    candlesBySymbol['^NSEI'] = [
      { time: t1010, open: 25405, high: 25450, low: 25398, close: 25445, volume: 200 },
      { time: t1015, open: 25445, high: 25452, low: 25440, close: 25448, volume: 50 },
    ];

    const checkRes = await service.evaluateActiveWatches({
      now: makeIstDate('2026-11-27', 10, 16),
    });

    assert.strictEqual(checkRes.notifiedIds.length, 1);
    assert.strictEqual(checkRes.remainingActiveCount, 0);
    assert.strictEqual(checkRes.schedulerDeleted, true);
    assert.strictEqual(getDeleteCalls(), 1);
    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].includes('BUY RECOMMENDATION'));
    assert.ok(sentMessages[0].includes('NIFTY'));
  });

  it('handles SELL reversal on closed 5m red candle and monitors multiple instruments concurrently', async () => {
    const { service, sentMessages, candlesBySymbol, getDeleteCalls } = createHarness();
    const t1100 = Math.floor(makeIstDate('2026-11-27', 11, 0).getTime() / 1000);
    const t1105 = Math.floor(makeIstDate('2026-11-27', 11, 5).getTime() / 1000);

    candlesBySymbol['NIFTY'] = [{ time: t1100, open: 25500, high: 25510, low: 25480, close: 25485, volume: 100 }];
    candlesBySymbol['^NSEI'] = candlesBySymbol['NIFTY'];
    candlesBySymbol['BANKNIFTY'] = [{ time: t1100, open: 53000, high: 53120, low: 52990, close: 53115, volume: 100 }];
    candlesBySymbol['^NSEBANK'] = candlesBySymbol['BANKNIFTY'];

    const hookAt = makeIstDate('2026-11-27', 11, 2);
    await service.handleIncomingWebhook({ pathInstrument: 'NIFTY', pathSide: 'BUY', now: hookAt });
    await service.handleIncomingWebhook({ pathInstrument: 'BANKNIFTY', pathSide: 'SELL', now: hookAt });

    // Deduplicate identical NIFTY BUY
    const dupRes = await service.handleIncomingWebhook({ pathInstrument: 'NIFTY', pathSide: 'BUY', now: hookAt });
    assert.strictEqual(dupRes.deduplicatedCount, 1);

    // At 11:06: NIFTY closed red (no BUY yet), BANKNIFTY closed red (SELL triggers!)
    candlesBySymbol['^NSEI'] = [{ time: t1100, open: 25500, high: 25505, low: 25475, close: 25480, volume: 120 }];
    candlesBySymbol['^NSEBANK'] = [{ time: t1100, open: 53110, high: 53130, low: 53020, close: 53035, volume: 150 }];

    const check1 = await service.evaluateActiveWatches({ now: makeIstDate('2026-11-27', 11, 6) });
    assert.strictEqual(check1.notifiedIds.length, 1);
    assert.strictEqual(check1.remainingActiveCount, 1);
    assert.strictEqual(check1.schedulerDeleted, false);
    assert.strictEqual(getDeleteCalls(), 0);
    assert.ok(sentMessages[0].includes('SELL RECOMMENDATION'));
    assert.ok(sentMessages[0].includes('BANKNIFTY'));

    // At 11:11: NIFTY 11:05 bar closes green (BUY triggers, scheduler now deleted!)
    candlesBySymbol['^NSEI'].push({ time: t1105, open: 25480, high: 25530, low: 25478, close: 25525, volume: 210 });
    const check2 = await service.evaluateActiveWatches({ now: makeIstDate('2026-11-27', 11, 11) });
    assert.strictEqual(check2.notifiedIds.length, 1);
    assert.strictEqual(check2.remainingActiveCount, 0);
    assert.strictEqual(check2.schedulerDeleted, true);
    assert.strictEqual(getDeleteCalls(), 1);
    assert.ok(sentMessages[1].includes('BUY RECOMMENDATION'));
  });

  it('expires unresolved watches silently and deletes scheduler at 3:00 PM IST cutoff', async () => {
    const { service, sentMessages, candlesBySymbol, getDeleteCalls } = createHarness();
    const t1430 = Math.floor(makeIstDate('2026-11-27', 14, 30).getTime() / 1000);
    candlesBySymbol['SENSEX'] = [{ time: t1430, open: 80100, high: 80120, low: 80000, close: 80010, volume: 100 }];
    candlesBySymbol['^BSESN'] = candlesBySymbol['SENSEX'];

    await service.handleIncomingWebhook({
      pathInstrument: 'SENSEX',
      pathSide: 'BUY',
      now: makeIstDate('2026-11-27', 14, 32),
    });

    const cutoffRes = await service.evaluateActiveWatches({
      now: makeIstDate('2026-11-27', 15, 1),
    });

    assert.strictEqual(cutoffRes.cutoffTriggered, true);
    assert.strictEqual(cutoffRes.expiredIds.length, 1);
    assert.strictEqual(cutoffRes.remainingActiveCount, 0);
    assert.strictEqual(cutoffRes.schedulerDeleted, true);
    assert.strictEqual(getDeleteCalls(), 1);
    assert.strictEqual(sentMessages.length, 0, '3:00 PM expiry must remain silent on Telegram');
  });
});
