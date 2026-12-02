import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert';
import * as http from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { InstrumentsService } from '../src/instruments/instruments.service';
import { YahooFinanceService } from '../src/yahoo/yahoo.service';
import { TelegramService } from '../src/telegram/telegram.service';
import { CloudSchedulerService } from '../src/liquidity-sweep/cloud-scheduler.service';
import { LiquiditySweepService } from '../src/liquidity-sweep/liquidity-sweep.service';
import { FirestoreService } from '../src/firestore/firestore.service';

describe('Liquidity Sweep HTTP E2E (NestJS)', () => {
  let app: INestApplication;
  let baseUrl: string;
  const sentMessages: string[] = [];
  let schedulerEnsureCalls = 0;
  let schedulerDeleteCalls = 0;

  before(async () => {
    process.env.NODE_ENV = 'test';
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(FirestoreService)
      .useValue({
        isReady: () => false,
        initialize: () => false,
        syncAllConfigFromFirestore: async () => {},
        getCronConfig: async () => null,
      })
      .overrideProvider(InstrumentsService)
      .useValue({
        getTradedInstruments: async () => ({
          instruments: [
            { symbolName: 'NIFTY', displayName: 'Nifty 50', underlyingSymbol: 'NIFTY', securityId: '13' },
            { symbolName: 'BANKNIFTY', displayName: 'Nifty Bank', underlyingSymbol: 'BANKNIFTY', securityId: '25' },
          ],
        }),
      })
      .overrideProvider(YahooFinanceService)
      .useValue({
        mapToYahooSymbol: (s: string) => (s.toUpperCase() === 'BANKNIFTY' ? '^NSEBANK' : '^NSEI'),
        getCandles: async () => {
          const nowSec = Math.floor(Date.now() / 1000) - 600;
          return {
            symbol: 'NIFTY',
            yahooSymbol: '^NSEI',
            interval: '5m',
            range: '1d',
            lastPrice: 25450,
            candles: [
              { time: nowSec, open: 25400, high: 25460, low: 25390, close: 25450, volume: 100 },
            ],
          };
        },
      })
      .overrideProvider(TelegramService)
      .useValue({
        sendMessage: async (text: string) => {
          sentMessages.push(text);
          return { success: true };
        },
      })
      .overrideProvider(CloudSchedulerService)
      .useValue({
        getJobName: () => 'projects/test/locations/asia-south1/jobs/liquidity-sweep-monitor',
        ensureMonitorJobExists: async () => {
          schedulerEnsureCalls += 1;
          return { success: true, created: true, alreadyExisted: false, jobName: 'liquidity-sweep-monitor' };
        },
        deleteMonitorJob: async () => {
          schedulerDeleteCalls += 1;
          return { success: true, deleted: true, alreadyDeleted: false, jobName: 'liquidity-sweep-monitor' };
        },
        getMonitorJobStatus: async () => ({
          jobId: 'liquidity-sweep-monitor',
          jobName: 'projects/test/locations/asia-south1/jobs/liquidity-sweep-monitor',
          exists: schedulerEnsureCalls > schedulerDeleteCalls,
          state: schedulerEnsureCalls > schedulerDeleteCalls ? 'ENABLED' : 'NOT_FOUND',
          schedule: '1-56/5 9-15 * * 1-5',
          timeZone: 'Asia/Kolkata',
          targetUrl: 'https://example.run.app/api/liquidity-sweep/cron-check',
          checkedAt: new Date().toISOString(),
        }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: false }));
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr: any = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (app) await app.close();
  });

  async function req(method: string, path: string, body?: any) {
    return new Promise<{ status: number; body: any }>((resolve, reject) => {
      const data = body !== undefined ? JSON.stringify(body) : undefined;
      const r = http.request(
        `${baseUrl}${path}`,
        {
          method,
          headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode || 0, body: text ? JSON.parse(text) : null });
          });
        },
      );
      r.on('error', reject);
      if (data) r.write(data);
      r.end();
    });
  }

  it('accepts simulate webhook, lists dashboard state, evaluates 5m reversal, sends Telegram, and deletes scheduler', async () => {
    const simRes = await req('POST', '/api/liquidity-sweep/simulate', {
      instrument: 'NIFTY',
      side: 'BUY',
      level: 25400,
      ignoreCutoff: true,
    });
    assert.strictEqual(simRes.status, 201);
    assert.strictEqual(simRes.body.accepted, true);
    assert.strictEqual(simRes.body.watches.length, 1);
    assert.strictEqual(schedulerEnsureCalls, 1);

    const listRes = await req('GET', '/api/liquidity-sweep');
    assert.strictEqual(listRes.status, 200);
    assert.strictEqual(listRes.body.active.length, 1);
    assert.strictEqual(listRes.body.webhookEndpoints.perInstrument.length, 2);

    // Override watch triggerCandleStartEpoch to match mock candle time for immediate force check
    const sweepService = app.get(LiquiditySweepService);
    const watch = listRes.body.active[0];
    const stored = await sweepService.getWatchById(watch.id);
    if (stored) {
      stored.triggerCandleStartEpoch = Math.floor(Date.now() / 1000) - 900;
    }

    const checkRes = await req('POST', '/api/liquidity-sweep/cron-check', { force: true });
    assert.strictEqual(checkRes.status, 200);
    assert.strictEqual(checkRes.body.notifiedIds.length, 1);
    assert.strictEqual(checkRes.body.schedulerDeleted, true);
    assert.strictEqual(schedulerDeleteCalls, 1);
    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].includes('BUY RECOMMENDATION'));
  });
});
