import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsNumber, IsOptional, IsString } from 'class-validator';

export enum LiquiditySweepSide {
  BUY = 'BUY',
  SELL = 'SELL',
}

export class LiquiditySweepWebhookDto {
  @ApiPropertyOptional({ description: 'Instrument symbol or name (e.g. NIFTY, BANKNIFTY, MIDCPNIFTY, SENSEX)' })
  @IsString()
  @IsOptional()
  instrument?: string;

  @ApiPropertyOptional({ description: 'Trade recommendation direction (BUY or SELL)', enum: LiquiditySweepSide })
  @IsString()
  @IsOptional()
  side?: string;

  @ApiPropertyOptional({ description: 'Optional liquidity pool price level' })
  @IsNumber()
  @IsOptional()
  @Type(() => Number)
  level?: number;

  @ApiPropertyOptional({ description: 'Optional webhook verification token' })
  @IsString()
  @IsOptional()
  token?: string;

  // Standard Dhan alert / postback fields that may arrive in raw Dhan POST payloads
  @ApiPropertyOptional({ description: 'Dhan client ID' })
  @IsString()
  @IsOptional()
  dhanClientId?: string;

  @ApiPropertyOptional({ description: 'Dhan security ID (e.g. 13 for NIFTY, 25 for BANKNIFTY)' })
  @IsString()
  @IsOptional()
  securityId?: string;

  @ApiPropertyOptional({ description: 'Dhan trading symbol' })
  @IsString()
  @IsOptional()
  tradingSymbol?: string;

  @ApiPropertyOptional({ description: 'Dhan custom symbol' })
  @IsString()
  @IsOptional()
  customSymbol?: string;

  @ApiPropertyOptional({ description: 'Generic symbol field' })
  @IsString()
  @IsOptional()
  symbol?: string;

  @ApiPropertyOptional({ description: 'Scrip / ticker alias' })
  @IsString()
  @IsOptional()
  ticker?: string;

  @ApiPropertyOptional({ description: 'Alert instrument name' })
  @IsString()
  @IsOptional()
  alertInstrument?: string;

  @ApiPropertyOptional({ description: 'Transaction type (BUY/SELL/B/S)' })
  @IsString()
  @IsOptional()
  transactionType?: string;

  @ApiPropertyOptional({ description: 'Trigger price from Dhan alert/order' })
  @IsNumber()
  @IsOptional()
  @Type(() => Number)
  triggerPrice?: number;

  @ApiPropertyOptional({ description: 'Alert target price' })
  @IsNumber()
  @IsOptional()
  @Type(() => Number)
  alertTargetPrice?: number;

  @ApiPropertyOptional({ description: 'Last/comparing price' })
  @IsNumber()
  @IsOptional()
  @Type(() => Number)
  price?: number;

  @ApiPropertyOptional({ description: 'Dhan alert ID' })
  @IsString()
  @IsOptional()
  alertId?: string;

  @ApiPropertyOptional({ description: 'Dhan order ID' })
  @IsString()
  @IsOptional()
  orderId?: string;

  @ApiPropertyOptional({ description: 'Correlation ID' })
  @IsString()
  @IsOptional()
  correlationId?: string;

  @ApiPropertyOptional({ description: 'Dhan nested condition object' })
  @IsOptional()
  condition?: Record<string, any>;
}

export class SimulateLiquiditySweepDto {
  @ApiProperty({ description: 'Preferred instrument (NIFTY, BANKNIFTY, MIDCPNIFTY, SENSEX)', example: 'NIFTY' })
  @IsString()
  instrument!: string;

  @ApiProperty({ description: 'Sweep direction (BUY = sweep low, SELL = sweep high)', enum: LiquiditySweepSide, example: 'BUY' })
  @IsEnum(LiquiditySweepSide)
  side!: LiquiditySweepSide;

  @ApiPropertyOptional({ description: 'Optional swept liquidity pool price level', example: 25600 })
  @IsNumber()
  @IsOptional()
  @Type(() => Number)
  level?: number;

  @ApiPropertyOptional({ description: 'Allow testing outside market hours / after 3:00 PM IST', default: true })
  @IsBoolean()
  @IsOptional()
  ignoreCutoff?: boolean;
}

export class CronCheckLiquiditySweepDto {
  @ApiPropertyOptional({ description: 'Optional specific watch ID to evaluate' })
  @IsString()
  @IsOptional()
  watchId?: string;

  @ApiPropertyOptional({ description: 'Bypass 3:00 PM IST cutoff for manual admin testing', default: false })
  @IsBoolean()
  @IsOptional()
  force?: boolean;
}
