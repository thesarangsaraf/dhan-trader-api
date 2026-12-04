process.env.NODE_ENV = 'test';
import 'reflect-metadata';
import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert';
import { EventEmitter } from 'events';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { FirestoreService } from '../src/firestore/firestore.service';
import { HistoricalDataService } from '../src/historical-data/historical-data.service';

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
    volume: 500,
  };
}

describe('Liquidity Sweep Historic Backtest E2E (NestJS)', () => {
  let app: INestApplication;

  before(async () => {
    const sampleCandles = [
      makeCandle('2025-10-31', 9, 15, 25800, 25850, 25700, 25740),
      makeCandle('2025-11-03', 9, 30, 25685, 25685, 25668, 25672),
      makeCandle('2025-11-03', 9, 35, 25673, 25715, 25670, 25712),
      makeCandle('2025-11-04', 10, 15, 25698, 25700, 25680, 25690),
      makeCandle('2025-11-04', 15, 25, 25700, 25725, 25695, 25720),
    ];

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
      .overrideProvider(HistoricalDataService)
      .useValue({
        getStatus: async (indexKey = 'NIFTY50') => ({
          storedInFirestore: indexKey === 'NIFTY50',
          syncInProgress: false,
          sourceRepo: 'https://github.com/example',
          collection: `historical_candles/${indexKey}_5M`,
          metadata:
            indexKey === 'NIFTY50'
              ? {
                  symbol: 'NIFTY 50',
                  totalCandles: sampleCandles.length,
                  firstMonth: '2025-10',
                  lastMonth: '2025-11',
                  months: ['2025-10', '2025-11'],
                  updatedAt: '2025-11-04T10:00:00.000Z',
                }
              : null,
        }),
        getFiveMinCandles: async () => ({
          success: true,
          symbol: 'NIFTY 50',
          timeframe: '5m',
          monthsRead: ['2025-10', '2025-11'],
          count: sampleCandles.length,
          candles: sampleCandles,
        }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: false }));
    await app.init();
  });

  after(async () => {
    if (app) await app.close();
  });

  async function req(method: string, path: string, body?: any) {
    const server = app.getHttpAdapter().getInstance();
    return new Promise<{ status: number; body: any }>((resolve, reject) => {
      const reqMock: any = new EventEmitter();
      reqMock.method = method;
      reqMock.url = path;
      reqMock.headers = { 'content-type': 'application/json' };
      reqMock.body = body;
      reqMock.connection = { remoteAddress: '127.0.0.1' };
      reqMock.socket = reqMock.connection;

      const resHeaders: Record<string, string> = {};
      const chunks: Buffer[] = [];
      const resMock: any = {
        statusCode: 200,
        setHeader: (k: string, v: string) => {
          resHeaders[k.toLowerCase()] = v;
        },
        getHeader: (k: string) => resHeaders[k.toLowerCase()],
        removeHeader: (k: string) => {
          delete resHeaders[k.toLowerCase()];
        },
        writeHead: (code: number) => {
          resMock.statusCode = code;
        },
        write: (chunk: any) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        },
        end: (chunk?: any) => {
          if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed: any = raw;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {}
          resolve({ status: resMock.statusCode, body: parsed });
        },
      };

      try {
        server(reqMock, resMock);
        process.nextTick(() => {
          if (body !== undefined) {
            reqMock.emit('data', Buffer.from(JSON.stringify(body)));
          }
          reqMock.emit('end');
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  it('lists available historical datasets and runs PDH/PDL Order Block retest backtest', async () => {
    const availRes = await req('GET', '/api/liquidity-sweep/available-data');
    assert.strictEqual(availRes.status, 200);
    assert.strictEqual(availRes.body.success, true);
    assert.strictEqual(availRes.body.datasets.length, 2);

    const backtestRes = await req('POST', '/api/liquidity-sweep/backtest', {
      index: 'NIFTY50',
      mode: 'PDH_PDL',
      side: 'BUY',
      fromDate: '2025-11-03',
      toDate: '2025-11-03',
      maxRetestDays: 5,
      stopLossPts: 12,
    });

    assert.strictEqual(backtestRes.status, 200);
    assert.strictEqual(backtestRes.body.success, true);
    assert.strictEqual(backtestRes.body.stopLossPts, 12);
    assert.strictEqual(backtestRes.body.maxSweepDistancePts, 40);
    assert.strictEqual(backtestRes.body.summary.entriesFilled, 1);
    assert.strictEqual(backtestRes.body.summary.eodExits, 1);
    assert.strictEqual(backtestRes.body.setups[0].side, 'BUY');
    assert.strictEqual(backtestRes.body.setups[0].entryPrice, 25685);
    assert.strictEqual(backtestRes.body.setups[0].stopLossPrice, 25673);
    assert.strictEqual(backtestRes.body.setups[0].entryDateIst, '2025-11-04');
    assert.strictEqual(backtestRes.body.setups[0].pnlPts, 35);
  });

  it('returns 404 for removed realtime webhook and cron endpoints', async () => {
    const webhookRes = await req('POST', '/api/webhooks/liquidity-sweep', { instrument: 'NIFTY' });
    assert.strictEqual(webhookRes.status, 404);

    const cronRes = await req('POST', '/api/liquidity-sweep/cron-check', {});
    assert.strictEqual(cronRes.status, 404);
  });
});
