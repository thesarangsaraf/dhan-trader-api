import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsNumber, IsOptional, IsString, Matches, Max, Min } from 'class-validator';

export enum LiquiditySweepSide {
  BUY = 'BUY',
  SELL = 'SELL',
}

export enum HistoricalSweepIndex {
  NIFTY50 = 'NIFTY50',
  BANKNIFTY = 'BANKNIFTY',
}

export enum SweepReferenceMode {
  PDH_PDL = 'PDH_PDL',
  CUSTOM_LEVEL = 'CUSTOM_LEVEL',
}

export enum SweepDirectionFilter {
  BUY = 'BUY',
  SELL = 'SELL',
  BOTH = 'BOTH',
}

export class RunHistoricalSweepTestDto {
  @ApiProperty({
    description: 'Historical 5-minute dataset index stored in Firestore',
    enum: HistoricalSweepIndex,
    example: HistoricalSweepIndex.NIFTY50,
  })
  @IsEnum(HistoricalSweepIndex)
  index!: HistoricalSweepIndex;

  @ApiPropertyOptional({
    description:
      'Liquidity reference mode: PDH_PDL (Previous Day D-1 and unswept Day-Before-Yesterday D-2 High/Low) or CUSTOM_LEVEL (user-specified price level)',
    enum: SweepReferenceMode,
    default: SweepReferenceMode.PDH_PDL,
  })
  @IsEnum(SweepReferenceMode)
  @IsOptional()
  mode?: SweepReferenceMode = SweepReferenceMode.PDH_PDL;

  @ApiPropertyOptional({
    description: 'Direction filter: BUY (low sweep), SELL (high sweep), or BOTH',
    enum: SweepDirectionFilter,
    default: SweepDirectionFilter.BOTH,
  })
  @IsEnum(SweepDirectionFilter)
  @IsOptional()
  side?: SweepDirectionFilter = SweepDirectionFilter.BOTH;

  @ApiPropertyOptional({
    description: 'Start date inclusive in IST (YYYY-MM-DD)',
    example: '2025-11-01',
  })
  @IsString()
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'fromDate must be in YYYY-MM-DD format' })
  fromDate?: string;

  @ApiPropertyOptional({
    description: 'End date inclusive in IST (YYYY-MM-DD)',
    example: '2025-11-30',
  })
  @IsString()
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'toDate must be in YYYY-MM-DD format' })
  toDate?: string;

  @ApiPropertyOptional({
    description: 'Start month inclusive in IST (YYYY-MM). Ignored if fromDate is set.',
    example: '2025-11',
  })
  @IsString()
  @IsOptional()
  @Matches(/^\d{4}-\d{2}$/, { message: 'fromMonth must be in YYYY-MM format' })
  fromMonth?: string;

  @ApiPropertyOptional({
    description: 'End month inclusive in IST (YYYY-MM). Ignored if toDate is set.',
    example: '2025-11',
  })
  @IsString()
  @IsOptional()
  @Matches(/^\d{4}-\d{2}$/, { message: 'toMonth must be in YYYY-MM format' })
  toMonth?: string;

  @ApiPropertyOptional({
    description: 'Custom liquidity pool price level (required when mode is CUSTOM_LEVEL)',
    example: 25000,
  })
  @IsNumber()
  @IsOptional()
  @Min(0.01)
  @Type(() => Number)
  customLevel?: number;

  @ApiPropertyOptional({
    description: 'Intraday IST cutoff time (HH:MM) after which new sweeps/impulses/entries expire',
    default: '15:00',
    example: '15:00',
  })
  @IsString()
  @IsOptional()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'cutoffTimeIst must be in HH:MM format' })
  cutoffTimeIst?: string = '15:00';

  @ApiPropertyOptional({
    description:
      'Maximum trading days to wait for a retest of the Order Block entry level (0 = same-day only, default = 5 trading days)',
    default: 5,
    minimum: 0,
    maximum: 30,
  })
  @IsInt()
  @IsOptional()
  @Min(0)
  @Max(30)
  @Type(() => Number)
  maxRetestDays?: number = 5;

  @ApiPropertyOptional({
    description: 'Fixed stop loss in index points from entry price (0 disables stop loss, default = 12)',
    default: 12,
    minimum: 0,
    maximum: 500,
  })
  @IsNumber()
  @IsOptional()
  @Min(0)
  @Max(500)
  @Type(() => Number)
  stopLossPts?: number = 12;

  @ApiPropertyOptional({
    description:
      'Maximum allowed sweep depth beyond reference level before reversal confirms (default: 40 pts for NIFTY50, 100 pts for BANKNIFTY; 0 = unlimited)',
    example: 40,
    minimum: 0,
    maximum: 2000,
  })
  @IsNumber()
  @IsOptional()
  @Min(0)
  @Max(2000)
  @Type(() => Number)
  maxSweepDistancePts?: number;
}
