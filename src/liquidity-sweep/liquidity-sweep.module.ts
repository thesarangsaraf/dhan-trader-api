import { Module } from '@nestjs/common';
import { HistoricalDataModule } from '../historical-data/historical-data.module';
import { LiquiditySweepController } from './liquidity-sweep.controller';
import { LiquiditySweepService } from './liquidity-sweep.service';

@Module({
  imports: [HistoricalDataModule],
  controllers: [LiquiditySweepController],
  providers: [LiquiditySweepService],
  exports: [LiquiditySweepService],
})
export class LiquiditySweepModule {}
