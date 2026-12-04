import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RunHistoricalSweepTestDto } from './dto/liquidity-sweep.dto';
import { LiquiditySweepService } from './liquidity-sweep.service';

@ApiTags('Liquidity Sweep')
@ApiBearerAuth()
@Controller('api/liquidity-sweep')
export class LiquiditySweepController {
  constructor(private readonly liquiditySweepService: LiquiditySweepService) {}

  @Get('available-data')
  @ApiOperation({
    summary: 'List available Firestore 5-minute historical datasets for liquidity sweep testing',
  })
  @ApiResponse({ status: 200, description: 'Available historical 5m datasets metadata' })
  async getAvailableDatasets() {
    return this.liquiditySweepService.getAvailableDatasets();
  }

  @Post('backtest')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Run liquidity sweep + Order Block pullback test on stored historical 5-minute candles',
    description:
      'Evaluates Previous Day High/Low (PDH_PDL) or a custom price level (CUSTOM_LEVEL) against stored 5-minute historical candles in Firestore, identifies the Order Block candle before the impulse, and measures retest pullback entries at OB high/low.',
  })
  @ApiResponse({ status: 200, description: 'Historical liquidity sweep backtest results and summary metrics' })
  async runHistoricalBacktest(@Body() dto: RunHistoricalSweepTestDto) {
    return this.liquiditySweepService.runHistoricalBacktest(dto);
  }
}
