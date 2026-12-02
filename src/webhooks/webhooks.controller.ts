import { Body, Controller, Headers, HttpCode, Optional, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../user-auth/public.decorator';
import { WebhooksService } from './webhooks.service';
import { DhanWebhookDto } from './dto/dhan-webhook.dto';
import { LiquiditySweepService } from '../liquidity-sweep/liquidity-sweep.service';
import { LiquiditySweepWebhookDto } from '../liquidity-sweep/dto/liquidity-sweep.dto';

@ApiTags('Webhooks')
@Controller('api/webhooks')
export class WebhooksController {
  constructor(
    private readonly webhooksService: WebhooksService,
    @Optional() private readonly liquiditySweepService?: LiquiditySweepService,
  ) {}

  @Post('dhan')
  @Public()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Dhan HQ postback webhook endpoint for alert and order execution notifications',
    description:
      'Receives HTTP POST payloads from DhanHQ when an alert condition triggers or an attached order status updates (TRADED, PENDING, REJECTED), extracts key execution metrics, and immediately dispatches a formatted notification to Telegram.',
  })
  @ApiResponse({ status: 200, description: 'Webhook processed successfully and Telegram notification evaluated' })
  async handleDhanWebhook(
    @Body() dto: DhanWebhookDto,
    @Headers('content-type') contentType?: string,
  ) {
    return this.webhooksService.handleDhanWebhook(dto, { contentType });
  }

  @Post('liquidity-sweep')
  @Public()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Dhan webhook endpoint for starting 5-minute Yahoo Finance liquidity sweep monitoring',
    description:
      'Invoked by Dhan alert webhook. Resolves instrument & BUY/SELL direction from payload, URL params, or Yahoo intraday Day High/Low, and creates the temporary 5-minute Cloud Scheduler job.',
  })
  @ApiResponse({ status: 200, description: 'Liquidity sweep webhook evaluated' })
  async handleLiquiditySweepWebhook(
    @Body() body?: LiquiditySweepWebhookDto,
    @Query() query?: Record<string, any>,
  ) {
    if (!this.liquiditySweepService) {
      return { success: false, accepted: false, message: 'LiquiditySweepService unavailable' };
    }
    return this.liquiditySweepService.handleIncomingWebhook({ body, query });
  }

  @Post('liquidity-sweep/:instrument')
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'Dhan liquidity sweep webhook with instrument encoded in URL path' })
  @ApiParam({ name: 'instrument', example: 'NIFTY' })
  async handleLiquiditySweepInstrumentWebhook(
    @Param('instrument') instrument: string,
    @Body() body?: LiquiditySweepWebhookDto,
    @Query() query?: Record<string, any>,
  ) {
    if (!this.liquiditySweepService) {
      return { success: false, accepted: false, message: 'LiquiditySweepService unavailable' };
    }
    return this.liquiditySweepService.handleIncomingWebhook({
      body,
      query,
      pathInstrument: instrument,
    });
  }

  @Post('liquidity-sweep/:instrument/:side')
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'Dhan liquidity sweep webhook with instrument and side (BUY/SELL) encoded in URL path' })
  @ApiParam({ name: 'instrument', example: 'NIFTY' })
  @ApiParam({ name: 'side', example: 'BUY' })
  async handleLiquiditySweepInstrumentSideWebhook(
    @Param('instrument') instrument: string,
    @Param('side') side: string,
    @Body() body?: LiquiditySweepWebhookDto,
    @Query() query?: Record<string, any>,
  ) {
    if (!this.liquiditySweepService) {
      return { success: false, accepted: false, message: 'LiquiditySweepService unavailable' };
    }
    return this.liquiditySweepService.handleIncomingWebhook({
      body,
      query,
      pathInstrument: instrument,
      pathSide: side,
    });
  }
}

