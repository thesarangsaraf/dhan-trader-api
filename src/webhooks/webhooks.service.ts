import { Injectable, Logger, Optional } from '@nestjs/common';
import { TelegramService } from '../telegram/telegram.service';
import { AlertsService } from '../alerts/alerts.service';
import { InstrumentsService } from '../instruments/instruments.service';
import { DhanService } from '../dhan/dhan.service';
import { DhanWebhookDto } from './dto/dhan-webhook.dto';
import { parseWebhookStringBody } from './webhook-body-parser.middleware';

function escapeHtml(text: any): string {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatInr(val: number): string {
  if (isNaN(val)) return '0.00';
  return val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function pickFirstDefined<T = any>(...values: T[]): T | undefined {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== '') {
      return v;
    }
  }
  return undefined;
}

function pickFirstPositiveNumber(...values: any[]): number | undefined {
  for (const v of values) {
    const num = Number(v);
    if (!isNaN(num) && num > 0) {
      return num;
    }
  }
  return undefined;
}

function cleanAlertNote(note?: string): string {
  if (!note) return '';
  return String(note)
    .replace(/\s*\[Webhook:\s*[^\]]+\]/gi, '')
    .trim();
}

const GENERIC_INSTRUMENT_CODES = new Set([
  'IDX_I',
  'OPTIDX',
  'OPTSTK',
  'FUTIDX',
  'FUTSTK',
  'NSE_FNO',
  'NSE_EQ',
  'BSE_FNO',
  'BSE_EQ',
  'MCX_COMM',
  'EQUITY',
  'INDEX',
  'DERIVATIVES',
  'OPTIONS',
  'FUTURES',
]);

function isGenericInstrumentCode(value?: string): boolean {
  if (!value) return true;
  return GENERIC_INSTRUMENT_CODES.has(String(value).trim().toUpperCase());
}

function parsePriceFromText(text?: string): number | undefined {
  if (!text) return undefined;
  const atMatch = text.match(/(?:\bat\b|>=|<=|>|<|=|₹)\s*₹?\s*([\d,]+(?:\.\d+)?)/i);
  if (atMatch?.[1]) {
    const val = Number(atMatch[1].replace(/,/g, ''));
    if (!isNaN(val) && val > 0) return val;
  }
  const matches = text.match(/[\d,]+(?:\.\d+)?/g);
  if (matches && matches.length > 0) {
    for (let i = matches.length - 1; i >= 0; i--) {
      const val = Number(matches[i].replace(/,/g, ''));
      if (!isNaN(val) && val > 0) return val;
    }
  }
  return undefined;
}

function parseConditionDetails(
  condition: any,
  notes?: string,
): { targetPrice?: number; operator?: string; conditionText?: string } {
  if (condition && typeof condition === 'object') {
    const targetPrice = pickFirstPositiveNumber(
      condition.comparingValue,
      condition.targetPrice,
      condition.price,
      condition.value,
    );
    const operator = pickFirstDefined(condition.operator, condition.comparisonType);
    const conditionText =
      operator && targetPrice ? `${operator} ${targetPrice}` : operator ? String(operator) : undefined;
    return { targetPrice, operator, conditionText };
  }

  if (typeof condition === 'number' && !isNaN(condition) && condition > 0) {
    return { targetPrice: condition, conditionText: String(condition) };
  }

  if (typeof condition === 'string' && condition.trim()) {
    const raw = condition.trim();
    return {
      targetPrice: parsePriceFromText(raw) ?? parsePriceFromText(notes),
      conditionText: raw,
    };
  }

  const fromNotes = parsePriceFromText(notes);
  return { targetPrice: fromNotes };
}

function extractAlertIdFromNotes(notes?: string): string | undefined {
  if (!notes) return undefined;
  const exitMatch = notes.match(/Exit\s+(?:order\s+)?for\s+(?:parent\s+)?(?:alert\s+)?#([\w-]+)/i);
  if (exitMatch?.[1]) return exitMatch[1];
  const hashMatch = notes.match(/#([A-Za-z0-9_-]{3,})/);
  return hashMatch?.[1];
}

function summarizeDefinedPayload(obj: Record<string, any>): string {
  const parts: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined || val === null || val === '') continue;
    if (/secret|token|password/i.test(key)) {
      parts.push(`${key}=***`);
      continue;
    }
    const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
    parts.push(`${key}=${str.length > 120 ? `${str.slice(0, 120)}...` : str}`);
  }
  return parts.join(', ');
}

interface NormalizedWebhook extends DhanWebhookDto {
  alertSecurityId?: string;
  alertType?: string;
  alertConditionText?: string;
  alertOperator?: string;
  extractedAlertIdFromNotes?: string;
  isStopLossOrExitHint?: boolean;
  hasAlertWebhookFields?: boolean;
  positionStatus?: string;
}

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    private readonly telegramService: TelegramService,
    @Optional() private readonly alertsService?: AlertsService,
    @Optional() private readonly instrumentsService?: InstrumentsService,
    @Optional() private readonly dhanService?: DhanService,
  ) {}

  /**
   * Process Dhan Postback / Webhook POST payload.
   * Cleanly separates two independent Dhan webhook flows on POST /api/webhooks/dhan:
   * 1. Dhan Alert Trigger Webhooks ({ SecurityID, Instrument, AlertType, Condition, Notes }) -> pure alert notification.
   * 2. Dhan Order Postbacks ({ orderId, orderStatus, ... }) -> enriched strictly via Dhan /orders (by orderId) and /positions,
   *    with optional best-effort alert state sync if a correlation/order matches an alert.
   */
  async handleDhanWebhook(
    rawPayload: DhanWebhookDto | Record<string, any> | string,
    meta?: { contentType?: string },
  ): Promise<{
    success: boolean;
    message: string;
    webhookType: 'ALERT_TRIGGER' | 'ORDER_POSTBACK' | 'UNKNOWN';
    matchedAlertId?: string;
    telegramSent: boolean;
    telegramReason?: string;
    data: {
      orderId?: string;
      orderStatus?: string;
      instrument?: string;
      targetPrice?: number;
      action?: string;
      attachedSymbol?: string;
      price?: number;
      quantity?: number;
      positionStatus?: string;
    };
  }> {
    const unwrapped = this.unwrapRawPayload(rawPayload);
    const dto = this.normalizePayload(unwrapped);

    const hasOrderFields = Boolean(
      dto.orderId ||
      dto.orderStatus ||
      dto.tradingSymbol ||
      dto.securityId ||
      (Array.isArray(unwrapped?.orders) && unwrapped.orders.length > 0),
    );
    const isAlertOnlyWebhook = Boolean(dto.hasAlertWebhookFields && !hasOrderFields);

    this.logger.log(
      `📥 Received Dhan Webhook (${isAlertOnlyWebhook ? 'ALERT_TRIGGER' : hasOrderFields ? 'ORDER_POSTBACK' : 'UNKNOWN'}): orderId=${dto.orderId || 'N/A'}, status=${dto.orderStatus || 'N/A'}, symbol=${dto.tradingSymbol || 'N/A'}, securityId=${dto.securityId || dto.alertSecurityId || 'N/A'}`,
    );

    if (isAlertOnlyWebhook) {
      return this.handleAlertTriggerWebhook(dto);
    }

    if (!dto.orderId || !dto.orderStatus) {
      const summary = unwrapped && typeof unwrapped === 'object' ? summarizeDefinedPayload(unwrapped) : '';
      this.logger.warn(
        `⚠️ Incomplete Dhan Webhook payload (content-type=${meta?.contentType || 'none'}, fields={${summary}})`,
      );
    }

    // 1. Enrich missing execution fields strictly by orderId from Dhan's live order book & check position status
    await this.enrichFromDhanOrderBook(dto);

    // 2. Optional best-effort alert sync (for marking triggered alerts & showing trigger context if linked)
    let matchedAlert: any = null;
    if (this.alertsService && (dto.correlationId || dto.orderId || dto.securityId || dto.triggerPrice)) {
      if (typeof (this.alertsService as any).ensureSynced === 'function') {
        await (this.alertsService as any).ensureSynced().catch(() => {});
      }
      matchedAlert = this.findMatchingAlert(dto);
      if (!matchedAlert && typeof (this.alertsService as any).syncWithDhan === 'function') {
        await (this.alertsService as any).syncWithDhan().catch(() => {});
        matchedAlert = this.findMatchingAlert(dto);
      }
    }

    const orderStatus = (dto.orderStatus || 'UNKNOWN').toUpperCase();
    const action = (dto.transactionType || matchedAlert?.attachedOrder?.transactionType || 'BUY').toUpperCase();

    if (matchedAlert) {
      this.updateAlertFromWebhook(matchedAlert, dto);
    }

    // 3. Resolve optional trigger context and primary order execution details
    const { instrumentName, targetPrice, operator, remarks, hasTriggerContext } = this.resolveTriggerInfo(
      dto,
      matchedAlert,
    );
    const orderDetails = this.resolveOrderDetails(dto, matchedAlert, instrumentName);

    const isExitOrder = Boolean(
      action === 'SELL' ||
      matchedAlert?.isStopLossAlert ||
      dto.isStopLossOrExitHint ||
      /\[STOP LOSS\]|Exit\s+(?:order\s+)?for/i.test(remarks),
    );

    // 4. Construct Telegram message for Order Postback
    const messageHtml = this.formatTelegramMessage({
      orderStatus,
      action,
      instrumentName,
      targetPrice,
      operator,
      remarks,
      hasTriggerContext,
      hasAlertMatch: Boolean(matchedAlert),
      alertType: dto.alertType || null,
      alertConditionText: dto.alertConditionText || null,
      alertSecurityId: dto.alertSecurityId || null,
      hasAttachedOrder: true,
      isExitOrder,
      positionStatus: dto.positionStatus || null,
      ...orderDetails,
      orderId: dto.orderId || 'N/A',
      correlationId: dto.correlationId || matchedAlert?.id || null,
      exchangeSegment: dto.exchangeSegment || orderDetails.exchangeSegment || 'NSE_FNO',
      omsErrorCode: dto.omsErrorCode || null,
      omsErrorDescription: dto.omsErrorDescription || null,
    });

    const { telegramSent, telegramReason } = await this.dispatchTelegram(messageHtml);

    return {
      success: true,
      message: 'Dhan order postback processed and Telegram notification evaluated',
      webhookType: orderStatus === 'UNKNOWN' && !dto.orderId ? 'UNKNOWN' : 'ORDER_POSTBACK',
      matchedAlertId: matchedAlert?.id,
      telegramSent,
      telegramReason,
      data: {
        orderId: dto.orderId,
        orderStatus,
        instrument: instrumentName,
        targetPrice,
        action,
        attachedSymbol: orderDetails.attachedSymbol,
        price: orderDetails.executionPrice,
        quantity: orderDetails.quantity,
        ...(dto.positionStatus ? { positionStatus: dto.positionStatus } : {}),
      },
    };
  }

  /**
   * Handle standalone Dhan Alert Trigger webhooks ({ SecurityID, Instrument, AlertType, Condition, Notes }).
   * Strictly decoupled from order placement / order book lookups because Dhan alerts do not carry order info.
   */
  private async handleAlertTriggerWebhook(dto: NormalizedWebhook) {
    const { instrumentName, targetPrice, operator, remarks } = this.resolveTriggerInfo(dto, null);

    const messageHtml = this.formatTelegramMessage({
      orderStatus: 'ALERT_TRIGGERED',
      action: '',
      instrumentName,
      targetPrice,
      operator,
      remarks,
      hasTriggerContext: true,
      hasAlertMatch: false,
      alertType: dto.alertType || null,
      alertConditionText: dto.alertConditionText || null,
      alertSecurityId: dto.alertSecurityId || null,
      hasAttachedOrder: false,
      isExitOrder: Boolean(dto.isStopLossOrExitHint),
      positionStatus: null,
      attachedSymbol: instrumentName,
      quantity: 0,
      lots: 0,
      executionPrice: 0,
      totalValue: 0,
      orderType: '',
      productType: '',
      exchangeSegment: dto.exchangeSegment || 'NSE',
      orderId: 'N/A',
      correlationId: dto.correlationId || null,
      omsErrorCode: null,
      omsErrorDescription: null,
    });

    const { telegramSent, telegramReason } = await this.dispatchTelegram(messageHtml);

    return {
      success: true,
      message: 'Dhan price alert trigger processed and Telegram notification evaluated',
      webhookType: 'ALERT_TRIGGER' as const,
      telegramSent,
      telegramReason,
      data: {
        orderStatus: 'ALERT_TRIGGERED',
        instrument: instrumentName,
        targetPrice,
      },
    };
  }

  private async dispatchTelegram(messageHtml: string): Promise<{ telegramSent: boolean; telegramReason?: string }> {
    let teleRes: any = { success: false, reason: 'TelegramService not available' };
    if (this.telegramService && typeof this.telegramService.sendMessage === 'function') {
      teleRes = await this.telegramService.sendMessage(messageHtml, { parseMode: 'HTML' });
    }
    const telegramSent = Boolean(teleRes && teleRes.success);

    this.logger.log(
      `✈️ Telegram notification ${telegramSent ? 'dispatched successfully' : 'suppressed/failed'}: ${teleRes?.reason || 'OK'}`,
    );
    return { telegramSent, telegramReason: teleRes?.reason };
  }

  /**
   * Unwrap string bodies or nested Data/data/payload envelopes if present.
   */
  private unwrapRawPayload(raw: any): Record<string, any> {
    let obj: any = raw;
    if (typeof obj === 'string') {
      obj = parseWebhookStringBody(obj);
    }
    if (!obj || typeof obj !== 'object') {
      return {};
    }

    const hasRootOrderFields = Boolean(
      obj.orderId ||
      obj.order_id ||
      obj.orderStatus ||
      obj.order_status ||
      obj.alertId ||
      obj.condition ||
      obj.SecurityID ||
      obj.AlertType ||
      obj.Condition ||
      obj.Notes ||
      obj.Instrument,
    );
    if (!hasRootOrderFields) {
      const inner = obj.Data || obj.data || obj.payload;
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        return inner;
      }
    }
    return obj;
  }

  /**
   * Normalize Dhan postbacks (camelCase, snake_case, REST aliases, conditional trigger structures,
   * and Dhan Alert Trigger webhooks { SecurityID, Instrument, AlertType, Condition, Notes })
   * into a consistent NormalizedWebhook shape.
   */
  private normalizePayload(p: Record<string, any>): NormalizedWebhook {
    const firstOrder = Array.isArray(p.orders) && p.orders.length > 0 ? p.orders[0] : undefined;
    const cond = p.condition && typeof p.condition === 'object' ? p.condition : undefined;

    const orderId = pickFirstDefined(p.orderId, p.order_id, p.dhanOrderId, firstOrder?.orderId, firstOrder?.order_id);
    const orderSecurityId = pickFirstDefined(
      p.securityId,
      p.security_id,
      firstOrder?.securityId,
      firstOrder?.security_id,
    );
    const rawAlertSecurityId = pickFirstDefined(p.SecurityID, cond?.securityId);
    const rawNotes = pickFirstDefined(p.alertRemarks, p.alert_remarks, p.Notes, p.notes, cond?.userNote);
    const parsedCondition = parseConditionDetails(p.Condition ?? p.condition, rawNotes);
    const extractedAlertIdFromNotes = extractAlertIdFromNotes(rawNotes);
    const hasAlertWebhookFields = Boolean(
      p.SecurityID !== undefined || p.Instrument || p.AlertType || p.Condition !== undefined || p.Notes,
    );

    let alertInstrument = pickFirstDefined(p.alertInstrument, p.alert_instrument);
    if (!alertInstrument && p.Instrument && !isGenericInstrumentCode(p.Instrument)) {
      alertInstrument = String(p.Instrument).trim();
    }
    if (!alertInstrument && rawAlertSecurityId !== undefined && this.instrumentsService) {
      const condMeta = this.instrumentsService.findBySecurityId(String(rawAlertSecurityId));
      if (condMeta?.name) {
        alertInstrument = condMeta.name;
      } else if (typeof this.instrumentsService.getConfiguredIndicesSync === 'function') {
        const idxMeta = this.instrumentsService
          .getConfiguredIndicesSync()
          .find((idx) => String(idx.securityId) === String(rawAlertSecurityId));
        if (idxMeta) {
          alertInstrument = idxMeta.displayName || idxMeta.name || idxMeta.symbol;
        }
      }
    }

    // Only promote PascalCase SecurityID to order securityId if it resolves to a tradable contract (not a benchmark index)
    let resolvedOrderSecId = orderSecurityId;
    if (!resolvedOrderSecId && p.SecurityID !== undefined && this.instrumentsService) {
      const secMeta = this.instrumentsService.findBySecurityId(String(p.SecurityID));
      const isIndex = typeof this.instrumentsService.getConfiguredIndicesSync === 'function' &&
        this.instrumentsService.getConfiguredIndicesSync().some((idx) => String(idx.securityId) === String(p.SecurityID));
      if (secMeta && !isIndex) {
        resolvedOrderSecId = String(p.SecurityID);
      }
    }

    const normalized: NormalizedWebhook = {
      ...p,
      dhanClientId: pickFirstDefined(p.dhanClientId, p.dhan_client_id, p.clientId),
      orderId: orderId !== undefined ? String(orderId) : undefined,
      correlationId: pickFirstDefined(
        p.correlationId,
        p.correlation_id,
        firstOrder?.correlationId,
        p.alertId !== undefined ? String(p.alertId) : undefined,
        p.alert_id !== undefined ? String(p.alert_id) : undefined,
      ),
      orderStatus: pickFirstDefined(
        p.orderStatus,
        p.order_status,
        firstOrder?.orderStatus,
        firstOrder?.status,
        p.status,
        p.alertStatus,
      ),
      transactionType: pickFirstDefined(
        p.transactionType,
        p.transaction_type,
        p.action,
        p.side,
        firstOrder?.transactionType,
        firstOrder?.action,
      ),
      exchangeSegment: pickFirstDefined(
        p.exchangeSegment,
        p.exchange_segment,
        firstOrder?.exchangeSegment,
        cond?.exchangeSegment,
      ),
      productType: pickFirstDefined(p.productType, p.product_type, firstOrder?.productType),
      orderType: pickFirstDefined(p.orderType, p.order_type, firstOrder?.orderType),
      validity: pickFirstDefined(p.validity, firstOrder?.validity),
      tradingSymbol: pickFirstDefined(
        p.tradingSymbol,
        p.trading_symbol,
        p.customSymbol,
        p.symbol,
        firstOrder?.tradingSymbol,
        firstOrder?.customSymbol,
        firstOrder?.symbol,
      ),
      securityId: resolvedOrderSecId !== undefined ? String(resolvedOrderSecId) : undefined,
      quantity: pickFirstPositiveNumber(p.quantity, p.orderQty, p.order_qty, firstOrder?.quantity) ?? p.quantity,
      filled_qty:
        pickFirstPositiveNumber(p.filled_qty, p.filledQty, p.tradedQuantity, p.traded_qty, firstOrder?.filled_qty) ??
        p.filled_qty,
      tradedQuantity:
        pickFirstPositiveNumber(p.tradedQuantity, p.traded_qty, p.filledQty, p.filled_qty) ?? p.tradedQuantity,
      price: pickFirstPositiveNumber(p.price, firstOrder?.price) ?? p.price,
      averagePrice:
        pickFirstPositiveNumber(
          p.averagePrice,
          p.average_price,
          p.averageTradedPrice,
          p.tradedPrice,
          p.traded_price,
        ) ?? p.averagePrice,
      triggerPrice:
        pickFirstPositiveNumber(p.triggerPrice, p.trigger_price, parsedCondition.targetPrice) ?? p.triggerPrice,
      drvExpiryDate: pickFirstDefined(p.drvExpiryDate, p.drv_expiry_date, p.expiryDate, firstOrder?.expiryDate),
      drvOptionType: pickFirstDefined(p.drvOptionType, p.drv_option_type, p.optionType, firstOrder?.optionType),
      drvStrikePrice: pickFirstPositiveNumber(p.drvStrikePrice, p.drv_strike_price, p.strikePrice) ?? p.drvStrikePrice,
      omsErrorCode: pickFirstDefined(p.omsErrorCode, p.oms_error_code),
      omsErrorDescription: pickFirstDefined(p.omsErrorDescription, p.oms_error_description),
      alertInstrument,
      alertTargetPrice: pickFirstPositiveNumber(p.alertTargetPrice, p.alert_target_price, parsedCondition.targetPrice),
      alertRemarks: rawNotes,
      alertSecurityId: rawAlertSecurityId !== undefined ? String(rawAlertSecurityId) : undefined,
      alertType: pickFirstDefined(p.AlertType, p.alertType),
      alertConditionText: parsedCondition.conditionText,
      alertOperator: parsedCondition.operator,
      extractedAlertIdFromNotes,
      isStopLossOrExitHint: Boolean(rawNotes && /\[STOP LOSS\]|Exit\s+(?:order\s+)?for/i.test(String(rawNotes))),
      hasAlertWebhookFields,
    };

    return normalized;
  }

  /**
   * When Dhan sends an orderId with incomplete fields (MARKET order postback) OR sends an Alert Trigger
   * webhook ({ SecurityID, Instrument, AlertType, Condition, Notes }) without an orderId,
   * enrich execution details from Dhan's live order book and check current position exit status.
   */
  /**
   * When Dhan sends an Order Postback with an orderId but leaves price, quantity, symbol, or status
   * incomplete (common on MARKET order postbacks), enrich missing fields strictly by orderId from
   * Dhan's live order book and check current position exit status.
   */
  private async enrichFromDhanOrderBook(dto: NormalizedWebhook): Promise<void> {
    if (!dto.orderId || !this.dhanService || typeof this.dhanService.getOrders !== 'function') {
      return;
    }

    const statusUpper = (dto.orderStatus || '').toUpperCase();
    const needsPrice =
      !['REJECTED', 'CANCELLED', 'EXPIRED', 'PENDING', 'TRANSIT'].includes(statusUpper) &&
      !(Number(dto.averagePrice) > 0 || Number(dto.price) > 0);
    const needsQty = !(Number(dto.filled_qty) > 0 || Number(dto.tradedQuantity) > 0 || Number(dto.quantity) > 0);
    const needsStatus = !dto.orderStatus || statusUpper === 'UNKNOWN';
    const needsSymbol = !dto.tradingSymbol && !dto.securityId;

    if (!needsPrice && !needsQty && !needsStatus && !needsSymbol) {
      await this.enrichPositionStatus(dto, dto.securityId);
      return;
    }

    try {
      const ordersRes = await this.dhanService.getOrders();
      if (ordersRes?.ok && Array.isArray(ordersRes.data)) {
        const targetOrderId = String(dto.orderId).trim();
        const matchedOrder = ordersRes.data.find(
          (ord: any) => String(ord.orderId || ord.order_id || ord.dhanOrderId || '').trim() === targetOrderId,
        );

        if (matchedOrder) {
          if (needsStatus) {
            dto.orderStatus = pickFirstDefined(matchedOrder.orderStatus, matchedOrder.status, dto.orderStatus);
          }
          if (!dto.transactionType) {
            dto.transactionType = matchedOrder.transactionType;
          }
          if (!dto.exchangeSegment) {
            dto.exchangeSegment = matchedOrder.exchangeSegment;
          }
          if (!dto.productType) {
            dto.productType = matchedOrder.productType;
          }
          if (!dto.orderType) {
            dto.orderType = matchedOrder.orderType;
          }
          if (!dto.securityId && matchedOrder.securityId) {
            dto.securityId = String(matchedOrder.securityId);
          }
          if (!dto.tradingSymbol) {
            dto.tradingSymbol = pickFirstDefined(matchedOrder.tradingSymbol, matchedOrder.customSymbol, matchedOrder.symbol);
          }
          if (!dto.correlationId && matchedOrder.correlationId) {
            dto.correlationId = String(matchedOrder.correlationId);
          }
          if (needsQty) {
            const filled = pickFirstPositiveNumber(
              matchedOrder.filledQty,
              matchedOrder.filled_qty,
              matchedOrder.tradedQuantity,
            );
            const total = pickFirstPositiveNumber(matchedOrder.quantity, matchedOrder.orderQty);
            if (filled) dto.filled_qty = filled;
            if (total) dto.quantity = total;
          }
          if (needsPrice) {
            const avg = pickFirstPositiveNumber(
              matchedOrder.averageTradedPrice,
              matchedOrder.averagePrice,
              matchedOrder.tradedPrice,
              matchedOrder.price,
            );
            if (avg) dto.averagePrice = avg;
          }
          if (!dto.drvExpiryDate && matchedOrder.drvExpiryDate) dto.drvExpiryDate = matchedOrder.drvExpiryDate;
          if (!dto.drvOptionType && matchedOrder.drvOptionType) dto.drvOptionType = matchedOrder.drvOptionType;
          if (!dto.drvStrikePrice && matchedOrder.drvStrikePrice) dto.drvStrikePrice = Number(matchedOrder.drvStrikePrice);
          if (!dto.omsErrorCode && matchedOrder.omsErrorCode) dto.omsErrorCode = matchedOrder.omsErrorCode;
          if (!dto.omsErrorDescription && matchedOrder.omsErrorDescription) {
            dto.omsErrorDescription = matchedOrder.omsErrorDescription;
          }
        }
      }
    } catch {
      // Non-fatal: continue formatting with whatever payload fields are available
    }

    await this.enrichPositionStatus(dto, dto.securityId);
  }

  private async enrichPositionStatus(dto: NormalizedWebhook, securityId?: string): Promise<void> {
    if (!securityId || !this.dhanService || typeof (this.dhanService as any).getPositions !== 'function') {
      return;
    }
    const statusUpper = (dto.orderStatus || '').toUpperCase();
    const isTradedOrExit =
      ['TRADED', 'FILLED', 'EXECUTED'].includes(statusUpper) ||
      dto.isStopLossOrExitHint ||
      (dto.transactionType || '').toUpperCase() === 'SELL';
    if (!isTradedOrExit) return;

    try {
      const posRes = await (this.dhanService as any).getPositions();
      if (!posRes?.ok || !Array.isArray(posRes.data)) return;
      const matchedPos = posRes.data.find((p: any) => String(p.securityId || '').trim() === String(securityId).trim());
      if (!matchedPos) return;
      const netQty = Number(matchedPos.netQty || 0);
      if (netQty === 0) {
        dto.positionStatus = 'EXITED (Net Qty: 0)';
      } else {
        dto.positionStatus = `OPEN (Net Qty: ${netQty > 0 ? `+${netQty}` : netQty})`;
      }
    } catch {
      // Best-effort position check
    }
  }

  /**
   * Search both local memory alerts and synced Dhan alerts for the corresponding alert rule.
   */
  private findMatchingAlert(dto: NormalizedWebhook): any {
    if (!this.alertsService) return null;

    const merged = new Map<string, any>();
    for (const a of [...(this.alertsService.alerts || []), ...(this.alertsService.dhanAlerts || [])]) {
      const key = String(a.dhanAlertId || a.id || Math.random());
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, a);
      } else {
        const existingHasOrd = Boolean(existing.attachedOrder || existing.conditionalOrders?.length);
        const newHasOrd = Boolean(a.attachedOrder || a.conditionalOrders?.length);
        if (!existingHasOrd && newHasOrd) {
          merged.set(key, a);
        }
      }
    }
    const allAlerts = Array.from(merged.values());

    // Strategy A: Match by correlationId or #alertId extracted from Notes
    const corrCandidates = [dto.correlationId, dto.extractedAlertIdFromNotes].filter(Boolean).map(String);
    for (const corr of corrCandidates) {
      // If Notes indicates an exit/SL for #parentId, prefer the child SL alert first
      if (dto.isStopLossOrExitHint) {
        const slMatch = allAlerts.find(
          (a) =>
            a.isStopLossAlert &&
            (String(a.parentAlertId) === corr ||
              `DHAN-${a.parentAlertId}` === corr ||
              (a.remarks && a.remarks.includes(`#${corr}`))),
        );
        if (slMatch) return slMatch;
      }

      const match = allAlerts.find(
        (a) =>
          a.id === corr ||
          a.dhanAlertId === corr ||
          `DHAN-${a.dhanAlertId}` === corr ||
          a.correlationId === corr ||
          (a.remarks && a.remarks.includes(corr)) ||
          (Array.isArray(a.conditionalOrders) && a.conditionalOrders.some((o: any) => o.correlationId === corr)) ||
          (Array.isArray(a.orders) && a.orders.some((o: any) => o.correlationId === corr)),
      );
      if (match) return match;
    }

    // Strategy B: Match by orderId on attachedOrder or conditionalOrders
    if (dto.orderId) {
      const match = allAlerts.find(
        (a) =>
          a.attachedOrder?.orderId === dto.orderId ||
          (Array.isArray(a.conditionalOrders) && a.conditionalOrders.some((o: any) => o.orderId === dto.orderId)) ||
          (Array.isArray(a.orders) && a.orders.some((o: any) => o.orderId === dto.orderId)),
      );
      if (match) return match;
    }

    // Strategy C: Match by cleaned Notes / remarks text
    const cleanedIncomingNote = cleanAlertNote(dto.alertRemarks);
    if (cleanedIncomingNote && cleanedIncomingNote.length >= 4) {
      const lowerNote = cleanedIncomingNote.toLowerCase();
      const noteMatch =
        allAlerts.find((a) => cleanAlertNote(a.remarks).toLowerCase() === lowerNote) ||
        allAlerts.find((a) => {
          const r = cleanAlertNote(a.remarks).toLowerCase();
          return r.length >= 6 && (r.includes(lowerNote) || lowerNote.includes(r));
        });
      if (noteMatch) return noteMatch;
    }

    // Strategy D: Match by securityId on attached contract (prefer ACTIVE, then TRIGGERED)
    if (dto.securityId) {
      const secId = String(dto.securityId);
      const side = (dto.transactionType || '').toUpperCase();
      const matchesSecurity = (a: any) =>
        a.attachedOrder?.securityId === secId ||
        (Array.isArray(a.conditionalOrders) && a.conditionalOrders.some((o: any) => String(o.securityId) === secId)) ||
        (Array.isArray(a.orders) && a.orders.some((o: any) => String(o.securityId) === secId));
      const matchesSide = (a: any) => {
        if (!side) return true;
        const ordSide = (a.attachedOrder?.transactionType || a.conditionalOrders?.[0]?.transactionType || '').toUpperCase();
        return !ordSide || ordSide === side;
      };

      const activeExact = allAlerts.find((a) => a.status === 'ACTIVE' && matchesSecurity(a) && matchesSide(a));
      if (activeExact) return activeExact;

      const activeSec = allAlerts.find((a) => a.status === 'ACTIVE' && matchesSecurity(a));
      if (activeSec) return activeSec;

      const triggeredMatch = allAlerts.find((a) => a.status === 'TRIGGERED' && matchesSecurity(a) && matchesSide(a));
      if (triggeredMatch) return triggeredMatch;
    }

    // Strategy E: Match by condition trigger securityId (e.g. SecurityID from Alert Trigger webhook)
    if (dto.alertSecurityId) {
      const trigSecId = String(dto.alertSecurityId);
      const target = dto.alertTargetPrice || dto.triggerPrice || 0;
      const condMatches = allAlerts.filter((a) => String(a.securityId || '') === trigSecId);
      if (condMatches.length > 0) {
        if (target > 0) {
          const exactMatches = condMatches
            .filter((a) => a.targetPrice > 0 && Math.abs(a.targetPrice - target) <= Math.max(0.5, a.targetPrice * 0.0005))
            .sort((a, b) => Math.abs(a.targetPrice - target) - Math.abs(b.targetPrice - target));
          if (exactMatches.length > 0) {
            return (
              exactMatches.find((a) => a.status === 'ACTIVE') ||
              exactMatches.find((a) => a.status === 'TRIGGERED') ||
              exactMatches[0]
            );
          }

          const activeNearMatches = condMatches
            .filter((a) => a.status === 'ACTIVE' && a.targetPrice > 0 && Math.abs(a.targetPrice - target) <= a.targetPrice * 0.005)
            .sort((a, b) => Math.abs(a.targetPrice - target) - Math.abs(b.targetPrice - target));
          if (activeNearMatches.length > 0) {
            return activeNearMatches[0];
          }
        } else {
          const activeCond = condMatches.filter((a) => a.status === 'ACTIVE');
          if (activeCond.length === 1) return activeCond[0];
        }
      }
    }

    // Strategy F: Match active alert by triggerPrice / alertTargetPrice
    const target = dto.alertTargetPrice || dto.triggerPrice || 0;
    if (target > 0) {
      const activePriceMatches = allAlerts
        .filter((a) => a.status === 'ACTIVE' && a.targetPrice > 0 && Math.abs(a.targetPrice - target) <= Math.max(0.5, a.targetPrice * 0.001))
        .sort((a, b) => Math.abs(a.targetPrice - target) - Math.abs(b.targetPrice - target));
      if (activePriceMatches.length > 0) return activePriceMatches[0];
    }

    return null;
  }

  /**
   * Update the internal alert state to reflect the webhook event.
   */
  private updateAlertFromWebhook(alert: any, dto: DhanWebhookDto): void {
    const status = (dto.orderStatus || 'TRADED').toUpperCase();
    const execPrice = pickFirstPositiveNumber(dto.averagePrice, dto.price);

    if (status === 'TRADED' || status === 'FILLED' || status === 'EXECUTED') {
      alert.status = 'TRIGGERED';
      alert.triggeredAt = new Date().toISOString();
      if (execPrice) alert.triggeredPrice = execPrice;
    }

    if (alert.attachedOrder) {
      alert.attachedOrder.status = status;
      if (dto.orderId) alert.attachedOrder.orderId = dto.orderId;
      if (execPrice) alert.attachedOrder.price = execPrice;
      alert.attachedOrder.executedAt = new Date().toISOString();
    }

    if (Array.isArray(alert.conditionalOrders)) {
      for (const ord of alert.conditionalOrders) {
        if (!dto.securityId || String(ord.securityId) === String(dto.securityId) || ord.orderId === dto.orderId) {
          ord.status = status;
          if (dto.orderId) ord.orderId = dto.orderId;
          if (execPrice) ord.price = execPrice;
          ord.executedAt = new Date().toISOString();
        }
      }
    }
  }

  /**
   * Resolve the primary trigger instrument and trigger price.
   */
  private resolveTriggerInfo(
    dto: NormalizedWebhook,
    matchedAlert: any,
  ): {
    instrumentName: string;
    targetPrice: number;
    operator: string;
    remarks: string;
    hasTriggerContext: boolean;
  } {
    if (dto.alertInstrument) {
      return {
        instrumentName: dto.alertInstrument,
        targetPrice: dto.alertTargetPrice || matchedAlert?.targetPrice || dto.triggerPrice || dto.price || 0,
        operator: dto.alertOperator || matchedAlert?.operator || 'GREATER_THAN_EQUAL',
        remarks: cleanAlertNote(dto.alertRemarks) || cleanAlertNote(matchedAlert?.remarks) || 'Price Alert Trigger',
        hasTriggerContext: true,
      };
    }

    if (matchedAlert) {
      return {
        instrumentName: matchedAlert.instrument || 'NIFTY 50',
        targetPrice: matchedAlert.targetPrice || dto.alertTargetPrice || dto.triggerPrice || 0,
        operator: matchedAlert.operator || dto.alertOperator || 'GREATER_THAN_EQUAL',
        remarks: cleanAlertNote(matchedAlert.remarks) || cleanAlertNote(dto.alertRemarks) || '',
        hasTriggerContext: true,
      };
    }

    let inferred = 'NIFTY 50';
    const textHint = `${dto.tradingSymbol || ''} ${dto.alertRemarks || ''}`.toUpperCase();
    if (textHint.includes('BANKNIFTY') || textHint.includes('BANK NIFTY')) {
      inferred = 'BANK NIFTY';
    } else if (textHint.includes('MIDCP') || textHint.includes('MIDCAP')) {
      inferred = 'MIDCAP NIFTY';
    } else if (textHint.includes('SENSEX')) {
      inferred = 'SENSEX';
    } else if (textHint.includes('NIFTY')) {
      inferred = 'NIFTY 50';
    } else if ((dto.securityId || dto.alertSecurityId) && this.instrumentsService) {
      const secLookup = dto.securityId || dto.alertSecurityId;
      const meta = secLookup ? this.instrumentsService.findBySecurityId(secLookup) : undefined;
      if (meta?.name) {
        const metaUpper = meta.name.toUpperCase();
        if (metaUpper.includes('BANKNIFTY') || metaUpper.includes('BANK NIFTY')) inferred = 'BANK NIFTY';
        else if (metaUpper.includes('MIDCP') || metaUpper.includes('MIDCAP')) inferred = 'MIDCAP NIFTY';
        else if (metaUpper.includes('SENSEX')) inferred = 'SENSEX';
        else if (metaUpper.includes('NIFTY')) inferred = 'NIFTY 50';
        else inferred = meta.name;
      }
    }

    const hasTriggerContext = Boolean(
      dto.hasAlertWebhookFields ||
      (dto.triggerPrice && dto.triggerPrice > 0) ||
      (dto.alertTargetPrice && dto.alertTargetPrice > 0) ||
      cleanAlertNote(dto.alertRemarks),
    );

    return {
      instrumentName: inferred,
      targetPrice: dto.alertTargetPrice || dto.triggerPrice || 0,
      operator: dto.alertOperator || 'TARGET_MET',
      remarks: cleanAlertNote(dto.alertRemarks) || '',
      hasTriggerContext,
    };
  }

  /**
   * Resolve attached order details (symbol, strike, option type, lots, price, value).
   */
  private resolveOrderDetails(
    dto: NormalizedWebhook,
    matchedAlert: any,
    triggerInstrument: string,
  ): {
    attachedSymbol: string;
    quantity: number;
    lots: number;
    executionPrice: number;
    orderType: string;
    productType: string;
    exchangeSegment: string;
    strikePrice?: number;
    optionType?: string;
    expiryDate?: string;
    totalValue: number;
  } {
    const matchedOrd = matchedAlert?.attachedOrder || matchedAlert?.conditionalOrders?.[0] || matchedAlert?.orders?.[0];
    let attachedSymbol =
      dto.tradingSymbol ||
      matchedOrd?.customSymbol ||
      matchedOrd?.symbol ||
      matchedOrd?.tradingSymbol ||
      '';

    let secMeta: any;
    const effectiveSecId = dto.securityId || matchedOrd?.securityId;
    if (effectiveSecId && this.instrumentsService) {
      secMeta = this.instrumentsService.findBySecurityId(String(effectiveSecId));
      if (secMeta && (!attachedSymbol || attachedSymbol.startsWith('SEC-'))) {
        attachedSymbol = secMeta.customSymbol || secMeta.symbol || secMeta.tradingSymbol || '';
      }
    }

    if (!attachedSymbol) {
      attachedSymbol = effectiveSecId ? `Security #${effectiveSecId}` : triggerInstrument;
    }

    const qty = parseInt(
      String(dto.filled_qty || dto.tradedQuantity || dto.quantity || matchedOrd?.quantity || 0),
      10,
    );
    const execPrice = parseFloat(
      String(dto.averagePrice || dto.price || matchedOrd?.price || 0),
    );

    // Resolve lot size and computed lots (do not fabricate 1 lot when quantity is 0)
    let lotSize = 1;
    if (secMeta?.lotSize) {
      lotSize = secMeta.lotSize;
    } else if (matchedOrd?.lotSize) {
      lotSize = matchedOrd.lotSize;
    } else if (this.instrumentsService) {
      lotSize = this.instrumentsService.getLotSizeForInstrument(attachedSymbol || triggerInstrument) || 1;
    }
    const computedLots =
      qty > 0
        ? lotSize > 1
          ? Math.round((qty / lotSize) * 100) / 100
          : matchedOrd?.lots || 1
        : 0;

    const orderType = (dto.orderType || matchedOrd?.orderType || 'MARKET').toUpperCase();
    let productType = (dto.productType || matchedOrd?.productType || 'INTRADAY').toUpperCase();
    if (productType === 'INTRADAY') productType = 'INTRADAY (MIS)';
    else if (productType === 'CNC') productType = 'CNC (Delivery)';
    else if (productType === 'MARGIN') productType = 'MARGIN (NRML)';

    const exchangeSegment =
      dto.exchangeSegment || matchedOrd?.exchangeSegment || secMeta?.exchangeSegment || 'NSE_FNO';
    const strikePrice = dto.drvStrikePrice || secMeta?.strikePrice || matchedOrd?.strikePrice;
    const optionType = (dto.drvOptionType || secMeta?.optionType || matchedOrd?.optionType || '').toUpperCase();
    const expiryDate = dto.drvExpiryDate || secMeta?.expiryDate || matchedOrd?.expiryDate;

    const totalValue = qty > 0 && execPrice > 0 ? qty * execPrice : 0;

    return {
      attachedSymbol,
      quantity: qty,
      lots: computedLots,
      executionPrice: execPrice,
      orderType,
      productType,
      exchangeSegment,
      strikePrice,
      optionType,
      expiryDate,
      totalValue,
    };
  }

  /**
   * Format message in Telegram HTML parse mode.
   */
  formatTelegramMessage(params: {
    orderStatus: string;
    action: string;
    instrumentName: string;
    targetPrice: number;
    operator: string;
    remarks: string;
    hasTriggerContext?: boolean;
    hasAlertMatch?: boolean;
    alertType?: string | null;
    alertConditionText?: string | null;
    alertSecurityId?: string | null;
    hasAttachedOrder?: boolean;
    isExitOrder?: boolean;
    positionStatus?: string | null;
    attachedSymbol: string;
    quantity: number;
    lots: number;
    executionPrice: number;
    totalValue: number;
    orderType: string;
    productType: string;
    exchangeSegment: string;
    strikePrice?: number;
    optionType?: string;
    expiryDate?: string;
    orderId: string;
    correlationId: string | null;
    omsErrorCode: string | null;
    omsErrorDescription: string | null;
  }): string {
    const {
      orderStatus,
      action,
      instrumentName,
      targetPrice,
      operator,
      remarks,
      hasTriggerContext = true,
      hasAlertMatch = false,
      alertType,
      alertConditionText,
      alertSecurityId,
      hasAttachedOrder = true,
      isExitOrder = false,
      positionStatus,
      attachedSymbol,
      quantity,
      lots,
      executionPrice,
      totalValue,
      orderType,
      productType,
      exchangeSegment,
      strikePrice,
      optionType,
      expiryDate,
      orderId,
      correlationId,
      omsErrorCode,
      omsErrorDescription,
    } = params;

    const sideIcon = action === 'BUY' ? '🟢 BUY' : '🔴 SELL';
    const isExitedPos = Boolean(positionStatus && positionStatus.startsWith('EXITED'));

    let headerBanner: string;
    if (orderStatus === 'ALERT_TRIGGERED') {
      headerBanner = `🔔 <b>DHAN PRICE ALERT TRIGGERED</b>`;
    } else if (orderStatus === 'REJECTED') {
      headerBanner = hasAlertMatch
        ? `⚠️ <b>DHAN ALERT TRIGGERED — ORDER REJECTED</b> ❌`
        : `❌ <b>DHAN ORDER REJECTED</b>`;
    } else if (orderStatus === 'PENDING' || orderStatus === 'TRANSIT') {
      if (hasAlertMatch) {
        headerBanner = isExitOrder
          ? `🛑 <b>DHAN EXIT ALERT TRIGGERED — ORDER PLACED (${escapeHtml(orderStatus)})</b> ⏳`
          : `⚡ <b>DHAN ALERT TRIGGERED — ORDER PLACED (${escapeHtml(orderStatus)})</b> ⏳`;
      } else {
        headerBanner = `⏳ <b>DHAN ORDER PLACED (${escapeHtml(orderStatus)})</b>`;
      }
    } else if (orderStatus === 'PART_TRADED') {
      headerBanner = hasAlertMatch
        ? `⚡ <b>DHAN ALERT TRIGGERED — PARTIALLY EXECUTED</b> ⏳`
        : `⏳ <b>DHAN ORDER PARTIALLY EXECUTED</b>`;
    } else if (orderStatus === 'CANCELLED' || orderStatus === 'EXPIRED') {
      headerBanner = hasAlertMatch
        ? `🚫 <b>DHAN ALERT TRIGGERED — ORDER ${escapeHtml(orderStatus)}</b>`
        : `🚫 <b>DHAN ORDER ${escapeHtml(orderStatus)}</b>`;
    } else if (orderStatus === 'UNKNOWN') {
      headerBanner = `⚠️ <b>DHAN WEBHOOK RECEIVED — STATUS UNKNOWN</b>`;
    } else if (hasAlertMatch) {
      headerBanner = isExitOrder
        ? `🛑 <b>DHAN EXIT ORDER EXECUTED</b> ✅`
        : `⚡ <b>DHAN ALERT TRIGGERED &amp; ORDER EXECUTED</b> ✅`;
    } else if (isExitOrder || isExitedPos) {
      headerBanner = isExitedPos
        ? `🛑 <b>DHAN ORDER EXECUTED — POSITION EXITED</b> ✅`
        : `🔴 <b>DHAN SELL ORDER EXECUTED</b> ✅`;
    } else {
      headerBanner = `🟢 <b>DHAN ORDER EXECUTED</b> ✅`;
    }

    const timeStr = new Date().toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });

    const lines: string[] = [headerBanner];

    if (hasTriggerContext) {
      lines.push('');
      lines.push(`🎯 <b>Trigger Alert Details:</b>`);
      lines.push(`• <b>Instrument:</b> <code>${escapeHtml(instrumentName)}</code>`);
      if (targetPrice > 0 || orderStatus !== 'ALERT_TRIGGERED') {
        lines.push(`• <b>Trigger Price Level:</b> ₹${formatInr(targetPrice)}`);
      }
      if (alertType) {
        lines.push(`• <b>Alert Type:</b> ${escapeHtml(alertType)}`);
      }
      if (alertConditionText) {
        lines.push(`• <b>Condition:</b> <code>${escapeHtml(alertConditionText)}</code>`);
      } else if (operator && operator !== 'TARGET_MET') {
        lines.push(`• <b>Condition:</b> Price crossed target (<code>${escapeHtml(operator)}</code>)`);
      }
      if (remarks) {
        lines.push(`• <b>Note:</b> ${escapeHtml(remarks)}`);
      }
    }

    if (hasAttachedOrder) {
      lines.push('');
      lines.push(hasAlertMatch ? `📦 <b>Attached Order Execution:</b>` : `📦 <b>Order Execution Details:</b>`);
      lines.push(`• <b>Action:</b> ${sideIcon}${isExitOrder ? ' (Exit / Square-off)' : ''}`);
      lines.push(`• <b>Contract / Symbol:</b> <code>${escapeHtml(attachedSymbol)}</code>`);
      lines.push(`• <b>Order Status:</b> <b>${escapeHtml(orderStatus)}</b>`);
      if (positionStatus) {
        lines.push(`• <b>Position Status:</b> <b>${escapeHtml(positionStatus)}</b>`);
      }

      const lotsDisplay = lots > 0 ? ` (${lots} ${lots === 1 ? 'lot' : 'lots'})` : '';
      lines.push(`• <b>Quantity:</b> ${quantity} units${lotsDisplay}`);

      if (executionPrice > 0) {
        lines.push(`• <b>Execution Price:</b> ₹${formatInr(executionPrice)}`);
        if (totalValue > 0) {
          lines.push(`• <b>Traded Value:</b> ₹${formatInr(totalValue)}`);
        }
      } else {
        lines.push(`• <b>Price:</b> ${orderType === 'MARKET' ? 'MARKET' : 'N/A'}`);
      }

      lines.push(`• <b>Type &amp; Product:</b> ${escapeHtml(orderType)} | ${escapeHtml(productType)}`);

      if (strikePrice || optionType || expiryDate) {
        lines.push('');
        lines.push(`📋 <b>Option Contract Details:</b>`);
        if (strikePrice) lines.push(`• <b>Strike Price:</b> ₹${formatInr(strikePrice)}`);
        if (optionType) lines.push(`• <b>Option Type:</b> ${escapeHtml(optionType)}`);
        if (expiryDate) lines.push(`• <b>Expiry Date:</b> ${escapeHtml(expiryDate)}`);
      }
    }

    if (orderStatus === 'REJECTED' && (omsErrorDescription || omsErrorCode)) {
      lines.push('');
      lines.push(`⚠️ <b>Rejection Details:</b>`);
      lines.push(`• <b>Reason:</b> ${escapeHtml(omsErrorDescription || 'RMS / Exchange rejection')}`);
      if (omsErrorCode) lines.push(`• <b>Error Code:</b> <code>${escapeHtml(omsErrorCode)}</code>`);
    }

    lines.push('');
    lines.push(`🆔 <b>Identifiers &amp; Tracking:</b>`);
    if (orderStatus !== 'ALERT_TRIGGERED') {
      lines.push(`• <b>Order ID:</b> <code>${escapeHtml(orderId)}</code>`);
    }
    if (correlationId) {
      lines.push(`• <b>Correlation ID:</b> <code>${escapeHtml(correlationId)}</code>`);
    }
    if (alertSecurityId) {
      lines.push(`• <b>Alert Security ID:</b> <code>${escapeHtml(alertSecurityId)}</code>`);
    }
    lines.push(`• <b>Segment:</b> ${escapeHtml(exchangeSegment)}`);
    lines.push(`• <b>Execution Time:</b> ${timeStr} IST`);

    return lines.join('\n');
  }
}
