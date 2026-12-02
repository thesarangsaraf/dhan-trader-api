import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '../user-auth/roles.decorator';
import { UserRole } from '../user-auth/dto/create-user.dto';
import { CronCheckLiquiditySweepDto, SimulateLiquiditySweepDto } from './dto/liquidity-sweep.dto';
import { LiquiditySweepService } from './liquidity-sweep.service';

@ApiTags('Liquidity Sweep')
@ApiBearerAuth()
@Controller('api/liquidity-sweep')
export class LiquiditySweepController {
  constructor(private readonly liquiditySweepService: LiquiditySweepService) {}

  @Get()
  @ApiOperation({
    summary: 'List active & historical liquidity sweep watches, Cloud Scheduler status, and webhook URLs',
  })
  @ApiResponse({ status: 200, description: 'Liquidity sweep dashboard state' })
  async getDashboardState() {
    return this.liquiditySweepService.getDashboardState();
  }

  @Post('cron-check')
  @Roles(UserRole.ADMIN)
  @HttpCode(200)
  @ApiOperation({
    summary: 'Evaluate active liquidity sweep watches on Yahoo Finance 5m candles (Cloud Scheduler / Admin)',
    description:
      'Called every 5 minutes by the temporary Cloud Scheduler job (authenticated via x-cron-secret) or manually by an Admin. Enforces 3:00 PM IST cutoff, sends Telegram BUY/SELL recommendations on closed 5m reversal candles, and deletes the temporary Cloud Scheduler job once all active watches complete or at 3:00 PM IST.',
  })
  @ApiResponse({ status: 200, description: 'Evaluation cycle completed' })
  async runCronCheck(@Body() dto?: CronCheckLiquiditySweepDto) {
    return this.liquiditySweepService.evaluateActiveWatches({
      watchId: dto?.watchId,
      force: Boolean(dto?.force),
    });
  }

  @Post('simulate')
  @Roles(UserRole.ADMIN)
  @HttpCode(201)
  @ApiOperation({
    summary: 'Simulate a Dhan liquidity sweep webhook trigger for testing (Admin only)',
  })
  @ApiResponse({ status: 201, description: 'Simulated liquidity sweep watch created' })
  async simulateWebhook(@Body() dto: SimulateLiquiditySweepDto) {
    return this.liquiditySweepService.handleIncomingWebhook({
      body: {
        instrument: dto.instrument,
        side: dto.side,
        level: dto.level,
      },
      source: 'SIMULATION',
      ignoreCutoff: dto.ignoreCutoff !== false,
    });
  }

  @Post('stop-all')
  @Roles(UserRole.ADMIN)
  @HttpCode(200)
  @ApiOperation({
    summary: 'Cancel all active liquidity sweep watches and delete the temporary Cloud Scheduler job (Admin only)',
  })
  async stopAll() {
    return this.liquiditySweepService.stopAllAndDeleteScheduler();
  }

  @Post(':id/cancel')
  @Roles(UserRole.ADMIN)
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel an active liquidity sweep watch (Admin only)' })
  @ApiParam({ name: 'id', description: 'Liquidity sweep watch ID' })
  async cancelWatch(@Param('id') id: string) {
    return this.liquiditySweepService.cancelWatch(id);
  }

  @Delete(':id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Delete a liquidity sweep watch record (Admin only)' })
  @ApiParam({ name: 'id', description: 'Liquidity sweep watch ID' })
  async deleteWatch(@Param('id') id: string) {
    return this.liquiditySweepService.deleteWatch(id);
  }
}
