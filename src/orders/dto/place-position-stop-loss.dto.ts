import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsNotEmpty, IsNumber, IsOptional, IsPositive, IsString, Max, Min } from 'class-validator';

export class PlacePositionStopLossDto {
  @ApiProperty({ description: 'Dhan security ID of the open F&O position', example: '45021' })
  @IsNotEmpty()
  @IsString()
  securityId: string;

  @ApiPropertyOptional({
    description: 'F&O exchange segment (auto-resolved from position if omitted)',
    enum: ['NSE_FNO', 'BSE_FNO'],
    example: 'NSE_FNO',
  })
  @IsOptional()
  @IsString()
  exchangeSegment?: string;

  @ApiPropertyOptional({
    description: 'Product type of the open position',
    enum: ['INTRADAY', 'MARGIN'],
    example: 'INTRADAY',
  })
  @IsOptional()
  @IsString()
  productType?: string;

  @ApiPropertyOptional({
    description: 'Stop loss order type (SL = Stop Loss Limit, SL-M = Stop Loss Market)',
    enum: ['SL', 'SL-M'],
    default: 'SL',
  })
  @IsOptional()
  @IsIn(['SL', 'SL-M'])
  orderType?: 'SL' | 'SL-M';

  @ApiProperty({
    description: 'Trigger price at which the stop loss order activates',
    example: 95.0,
  })
  @IsNotEmpty()
  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  triggerPrice: number;

  @ApiPropertyOptional({
    description: 'Limit price for SL orders (auto-calculated from slippage buffer if omitted)',
    example: 93.0,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  price?: number;

  @ApiPropertyOptional({
    description: 'Percentage buffer beyond triggerPrice to compute limit price for SL orders (default 2%)',
    example: 2,
    default: 2,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(25)
  slippagePercent?: number;

  @ApiPropertyOptional({
    description: 'Fixed point buffer beyond triggerPrice to compute limit price for SL orders (overrides slippagePercent)',
    example: 2.0,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  slippagePoints?: number;

  @ApiPropertyOptional({
    description: 'Quantity to protect (defaults to full open position quantity)',
    example: 50,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  quantity?: number;

  @ApiPropertyOptional({
    description: 'Order validity',
    enum: ['DAY', 'IOC'],
    default: 'DAY',
  })
  @IsOptional()
  @IsIn(['DAY', 'IOC'])
  validity?: 'DAY' | 'IOC';
}
