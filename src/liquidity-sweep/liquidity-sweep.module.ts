import { Module } from '@nestjs/common';
import { InstrumentsModule } from '../instruments/instruments.module';
import { TelegramModule } from '../telegram/telegram.module';
import { YahooModule } from '../yahoo/yahoo.module';
import { CloudSchedulerService } from './cloud-scheduler.service';
import { LiquiditySweepController } from './liquidity-sweep.controller';
import { LiquiditySweepService } from './liquidity-sweep.service';

@Module({
  imports: [YahooModule, InstrumentsModule, TelegramModule],
  controllers: [LiquiditySweepController],
  providers: [CloudSchedulerService, LiquiditySweepService],
  exports: [CloudSchedulerService, LiquiditySweepService],
})
export class LiquiditySweepModule {}
