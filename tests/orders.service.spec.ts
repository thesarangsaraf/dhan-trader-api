process.env.NODE_ENV = 'test';
import test from 'node:test';
import assert from 'node:assert';
import { Test, TestingModule } from '@nestjs/testing';
import { OrdersService } from '../src/orders/orders.service';
import { DhanService } from '../src/dhan/dhan.service';
import { TelegramService } from '../src/telegram/telegram.service';
import { ConfigService } from '../src/config/config.service';
import { getAvailableFinancialYears } from '../src/orders/utils/financial-year.util';

test('OrdersService (NestJS)', async (t) => {
  let moduleRef: TestingModule;
  let service: OrdersService;

  const mockDhanService = {
    config: { clientId: '1106885516' },
    getOrders: async () => ({
      ok: true,
      data: [
        {
          orderId: 'DHAN-ORD-101',
          tradingSymbol: 'NIFTY 24500 CE',
          securityId: '45021',
          exchangeSegment: 'NSE_FNO',
          transactionType: 'BUY',
          orderType: 'LIMIT',
          productType: 'INTRADAY',
          quantity: 50,
          filledQty: 50,
          remainingQuantity: 0,
          price: 239.65,
          averageTradedPrice: 218.05,
          orderStatus: 'TRADED',
        },
      ],
    }),
    getPositions: async () => ({
      ok: true,
      data: [
        {
          positionId: 'POS-45021',
          tradingSymbol: 'NIFTY 24500 CE',
          securityId: '45021',
          exchangeSegment: 'NSE_FNO',
          productType: 'INTRADAY',
          netQty: 50,
          buyQty: 50,
          sellQty: 0,
          buyAvg: 130.0,
          sellAvg: 0,
          ltp: 135.0,
          realizedProfit: 0,
          unrealizedProfit: 250.0,
        },
      ],
    }),
    getFundLimits: async () => ({
      ok: true,
      data: {
        availMargin: 150000.0,
        utilizedMargin: 25000.0,
        collateralAmount: 0,
      },
    }),
    getHoldings: async () => ({
      ok: true,
      data: [
        {
          tradingSymbol: 'RELIANCE',
          totalQty: 100,
          currentValue: 250000.0,
        },
      ],
    }),
    placeOrder: async (orderPayload: any) => ({
      ok: true,
      data: {
        orderId: `DHAN-ORD-${Math.floor(Math.random() * 900000 + 100000)}`,
        orderStatus: 'EXECUTED',
        ...orderPayload,
      },
    }),
    modifyOrder: async (orderId: string, orderPayload: any) => ({
      ok: true,
      data: {
        orderId,
        orderStatus: 'PENDING',
        ...orderPayload,
      },
    }),
    cancelOrder: async (orderId: string) => ({
      ok: true,
      data: { orderId, orderStatus: 'CANCELLED' },
    }),
    exitAllPositions: async () => ({
      ok: true,
      data: { status: 'SUCCESS', message: 'All open positions exited successfully' },
    }),
    getLedgerReport: async (fromDate: string, toDate: string) => ({
      ok: true,
      data: [
        {
          dhanClientId: '1106885516',
          narration: 'UPI Fund Pay-In',
          voucherdate: '2026-05-01',
          exchange: 'NSE',
          voucherdesc: 'Receipt',
          vouchernumber: 'REC-001',
          debit: 0,
          credit: 50000,
          runbal: 150000,
        },
        {
          dhanClientId: '1106885516',
          narration: 'NSE F&O Daily Bill Settlement',
          voucherdate: '2026-05-10',
          exchange: 'NSE_FNO',
          voucherdesc: 'Bill',
          vouchernumber: 'BILL-002',
          debit: 0,
          credit: 720,
          runbal: 150720,
        },
        {
          dhanClientId: '1106885516',
          narration: 'DP Charges for Equity Sale',
          voucherdate: '2026-05-12',
          exchange: 'NSE',
          voucherdesc: 'DP Charge',
          vouchernumber: 'DP-003',
          debit: 15.93,
          credit: 0,
          runbal: 150704.07,
        },
      ],
    }),
    getTradeHistory: async (fromDate: string, toDate: string, page = 0) => ({
      ok: true,
      data: [
        {
          tradeId: 'TR-HIST-1',
          orderId: 'DHAN-ORD-101',
          exchangeOrderId: 'EX-ORD-1',
          exchangeTradeId: 'EX-TR-1',
          tradingSymbol: 'NIFTY 24500 CE',
          securityId: '45021',
          exchangeSegment: 'NSE_FNO',
          transactionType: 'BUY',
          productType: 'INTRADAY',
          tradedQuantity: 50,
          tradedPrice: 130.0,
          tradeValue: 6500.0,
          tradeDate: '2026-05-10',
          createTime: '2026-05-10 10:15:00',
        },
        {
          tradeId: 'TR-HIST-2',
          orderId: 'DHAN-ORD-102',
          exchangeOrderId: 'EX-ORD-2',
          exchangeTradeId: 'EX-TR-2',
          tradingSymbol: 'NIFTY 24500 CE',
          securityId: '45021',
          exchangeSegment: 'NSE_FNO',
          transactionType: 'SELL',
          productType: 'INTRADAY',
          tradedQuantity: 50,
          tradedPrice: 145.0,
          tradeValue: 7250.0,
          tradeDate: '2026-05-10',
          createTime: '2026-05-10 11:20:00',
        },
      ],
    }),
  };

  const mockTelegramService = {};

  moduleRef = await Test.createTestingModule({
    providers: [
      OrdersService,
      ConfigService,
      { provide: DhanService, useValue: mockDhanService },
      { provide: TelegramService, useValue: mockTelegramService },
    ],
  }).compile();

  service = moduleRef.get<OrdersService>(OrdersService);

  await t.test('lists orders and positions directly from Dhan API', async () => {
    const orders = await service.getOrders();
    assert.ok(Array.isArray(orders));
    assert.strictEqual(orders[0].orderId, 'DHAN-ORD-101');
    assert.strictEqual(orders[0].price, 218.05);
    assert.strictEqual(orders[0].averageTradedPrice, 218.05);
    assert.strictEqual(orders[0].limitPrice, 239.65);

    const posData = await service.getPositions();
    assert.ok(Array.isArray(posData.positions));
    assert.ok(posData.summary);
    assert.strictEqual(typeof posData.summary.netPnL, 'number');
    assert.strictEqual(posData.funds.availableBalance, 150000.0);

    const funds = await service.getFunds();
    assert.strictEqual(funds.availableBalance, 150000.0);
    assert.strictEqual(funds.utilizedMargin, 25000.0);
    assert.strictEqual(funds.collateralAmount, 0);
  });

  await t.test('places manual order on Dhan API', async () => {
    const res = await service.placeOrder({
      symbol: 'NIFTY 24500 CE',
      securityId: '45021',
      exchangeSegment: 'NSE_FNO',
      transactionType: 'BUY',
      orderType: 'MARKET',
      productType: 'INTRADAY',
      quantity: 50,
      price: 130.0,
    });

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.source, 'dhan_api');
    assert.strictEqual(res.order.status, 'EXECUTED');
    assert.strictEqual(res.order.quantity, 50);
  });

  await t.test('fetches historical trades by financial year and consolidates buy and sell into single trade row', async () => {
    const res = await service.getTradeHistory({ financialYear: '2026-2027' });
    assert.ok(res);
    assert.strictEqual(res.financialYear, '2026-2027');
    assert.strictEqual(res.fromDate, '2026-04-01');
    assert.strictEqual(res.summary.totalTrades, 1);
    assert.strictEqual(res.summary.closedTradesCount, 1);
    assert.strictEqual(res.summary.profitableTradesCount, 1);
    assert.strictEqual(res.summary.totalRealizedPnL, 750.0);
    assert.strictEqual(res.summary.totalQuantity, 50);
    assert.strictEqual(res.summary.winRate, 100);
    assert.strictEqual(res.trades.length, 1);
    assert.strictEqual(res.trades[0].symbol, 'NIFTY 24500 CE');
    assert.strictEqual(res.trades[0].buyPrice, 130.0);
    assert.strictEqual(res.trades[0].sellPrice, 145.0);
    assert.strictEqual(res.trades[0].pnl, 750.0);
    assert.strictEqual(res.trades[0].status, 'CLOSED');
    assert.ok(res.trades[0].executionTime);
  });

  await t.test('returns available financial years including current and historic FYs', async () => {
    const years = getAvailableFinancialYears();
    assert.ok(Array.isArray(years));
    assert.ok(years.length >= 5);
    assert.strictEqual(years[0].isCurrent, true);
    assert.ok(years[0].label.includes('Current'));
    assert.strictEqual(years[1].isCurrent, false);
  });

  await t.test('squares off all open positions on Dhan API', async () => {
    const res = await service.squareOffAllPositions();
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.source, 'dhan_api');
    assert.strictEqual(res.status, 'SUCCESS');
    assert.ok(res.message.includes('exited'));
  });

  await t.test('fetches and summarizes Dhan account ledger report', async () => {
    const ledger = await service.getLedgerReport({ financialYear: '2026-2027' });
    assert.strictEqual(ledger.financialYear, '2026-2027');
    assert.strictEqual(ledger.entries.length, 3);
    assert.strictEqual(ledger.summary.totalPayins, 50000);
    assert.strictEqual(ledger.summary.totalSettlementNet, 720);
    assert.strictEqual(ledger.summary.totalAccountCharges, 15.93);
    assert.strictEqual(ledger.summary.closingBalance, 150704.07);
    assert.strictEqual(ledger.summary.openingBalance, 100000);
    assert.strictEqual(ledger.entries[0].category, 'CHARGES_FEES');
  });

  await t.test('places Stop Loss order for open LONG and SHORT F&O positions with tick rounding and validation', async () => {
    const placedPayloads: any[] = [];
    const origPlaceOrder = mockDhanService.placeOrder;
    const origGetPositions = mockDhanService.getPositions;
    const origGetOrders = mockDhanService.getOrders;

    mockDhanService.placeOrder = async (payload: any) => {
      placedPayloads.push(payload);
      return { ok: true, data: { orderId: 'SL-ORD-501', orderStatus: 'PENDING' } };
    };
    mockDhanService.getOrders = async () => ({ ok: true, data: [] });

    try {
      // 1. Long F&O position (netQty: 50, ltp: 135) -> SELL SL with auto 2% buffer & 0.05 tick rounding
      const longRes = await service.placePositionStopLoss({
        securityId: '45021',
        triggerPrice: 110.03,
        orderType: 'SL',
      });
      assert.strictEqual(longRes.success, true);
      assert.strictEqual(longRes.order.transactionType, 'SELL');
      assert.strictEqual(longRes.order.orderType, 'SL');
      assert.strictEqual(longRes.order.triggerPrice, 110.05);
      assert.strictEqual(longRes.order.price, 107.85);
      assert.strictEqual(placedPayloads[0].quantity, 50);

      // 2. Reject LONG SL triggerPrice >= LTP
      await assert.rejects(
        () =>
          service.placePositionStopLoss({
            securityId: '45021',
            triggerPrice: 140,
            orderType: 'SL',
          }),
        /must be below current LTP/,
      );

      // 3. Reject non-F&O segment
      mockDhanService.getPositions = async () => ({
        ok: true,
        data: [
          {
            positionId: 'POS-EQ-1',
            tradingSymbol: 'RELIANCE',
            securityId: '2885',
            exchangeSegment: 'NSE_EQ',
            productType: 'INTRADAY',
            netQty: 10,
            ltp: 2500,
          },
        ],
      });
      await assert.rejects(
        () =>
          service.placePositionStopLoss({
            securityId: '2885',
            triggerPrice: 2400,
            orderType: 'SL',
          }),
        /restricted to open F&O positions/,
      );

      // 4. Short F&O position (netQty: -75, ltp: 120) -> BUY SL-M
      mockDhanService.getPositions = async () => ({
        ok: true,
        data: [
          {
            positionId: 'POS-45022',
            tradingSymbol: 'NIFTY 24600 PE',
            securityId: '45022',
            exchangeSegment: 'BSE_FNO',
            productType: 'MARGIN',
            netQty: -75,
            ltp: 120,
          },
        ],
      });
      const shortRes = await service.placePositionStopLoss({
        securityId: '45022',
        triggerPrice: 145,
        orderType: 'SL-M',
      });
      assert.strictEqual(shortRes.order.transactionType, 'BUY');
      assert.strictEqual(shortRes.order.orderType, 'SL-M');
      assert.strictEqual(shortRes.order.price, 0);
      assert.strictEqual(shortRes.order.quantity, 75);

      // 5. Duplicate SL exceeding open quantity is rejected
      mockDhanService.getOrders = async () => ({
        ok: true,
        data: [
          {
            orderId: 'EXISTING-SL-1',
            securityId: '45022',
            exchangeSegment: 'BSE_FNO',
            transactionType: 'BUY',
            orderType: 'SL',
            productType: 'MARGIN',
            quantity: 75,
            remainingQuantity: 75,
            triggerPrice: 145,
            price: 148,
            orderStatus: 'PENDING',
          },
        ],
      });
      await assert.rejects(
        () =>
          service.placePositionStopLoss({
            securityId: '45022',
            triggerPrice: 150,
            orderType: 'SL',
          }),
        /already cover 75 of 75 Qty/,
      );
    } finally {
      mockDhanService.placeOrder = origPlaceOrder;
      mockDhanService.getPositions = origGetPositions;
      mockDhanService.getOrders = origGetOrders;
    }
  });

  await t.test('modifies an open SL order and cancels open SL orders on position exit', async () => {
    const origGetOrders = mockDhanService.getOrders;
    const origCancelOrder = mockDhanService.cancelOrder;
    const origPlaceOrder = mockDhanService.placeOrder;
    const callOrder: string[] = [];

    mockDhanService.getOrders = async () => ({
      ok: true,
      data: [
        {
          orderId: 'SL-OPEN-99',
          tradingSymbol: 'NIFTY 24500 CE',
          securityId: '45021',
          exchangeSegment: 'NSE_FNO',
          transactionType: 'SELL',
          orderType: 'SL',
          productType: 'INTRADAY',
          quantity: 50,
          remainingQuantity: 50,
          price: 108,
          triggerPrice: 110,
          orderStatus: 'PENDING',
        },
      ],
    });

    try {
      // 1. Modify open SL order
      const modRes = await service.modifyOrder('SL-OPEN-99', {
        triggerPrice: 120,
        price: 118,
      });
      assert.strictEqual(modRes.success, true);
      assert.strictEqual(modRes.order.triggerPrice, 120);
      assert.strictEqual(modRes.order.price, 118);

      // 2. Exit position cancels open SL order first, then places MARKET exit
      mockDhanService.cancelOrder = async (orderId: string) => {
        callOrder.push(`CANCEL:${orderId}`);
        return { ok: true, data: { orderId, orderStatus: 'CANCELLED' } };
      };
      mockDhanService.placeOrder = async (payload: any) => {
        callOrder.push(`EXIT:${payload.transactionType}:${payload.orderType}:${payload.quantity}`);
        return { ok: true, data: { orderId: 'EXIT-ORD-1', orderStatus: 'TRADED' } };
      };

      const exitRes = await service.exitPosition({ securityId: '45021' });
      assert.strictEqual(exitRes.success, true);
      assert.deepStrictEqual(exitRes.cancelledStopLossOrderIds, ['SL-OPEN-99']);
      assert.deepStrictEqual(callOrder, ['CANCEL:SL-OPEN-99', 'EXIT:SELL:MARKET:50']);

      // 3. If cancelling open SL fails, exitPosition aborts before placing market exit
      callOrder.length = 0;
      mockDhanService.cancelOrder = async () => ({
        ok: false,
        status: 400,
        data: { errorMessage: 'Cancel failed' },
      });
      await assert.rejects(
        () => service.exitPosition({ securityId: '45021' }),
        /Failed to cancel open stop loss order SL-OPEN-99/,
      );
      assert.strictEqual(callOrder.length, 0);
    } finally {
      mockDhanService.getOrders = origGetOrders;
      mockDhanService.cancelOrder = origCancelOrder;
      mockDhanService.placeOrder = origPlaceOrder;
    }
  });
});
