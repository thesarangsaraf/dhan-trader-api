import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class ExitPositionDto {
  @ApiProperty({ description: 'Dhan security ID of the open position to square off', example: '45021' })
  @IsNotEmpty()
  @IsString()
  securityId: string;

  @ApiPropertyOptional({ description: 'Exchange segment of the position', example: 'NSE_FNO' })
  @IsOptional()
  @IsString()
  exchangeSegment?: string;

  @ApiPropertyOptional({
    description: 'Product type of the position',
    enum: ['INTRADAY', 'CNC', 'MARGIN'],
    example: 'INTRADAY',
  })
  @IsOptional()
  @IsString()
  productType?: string;

  @ApiPropertyOptional({
    description: 'Automatically cancel open pending SL / SL-M orders for this position before exiting',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  cancelOpenStopLoss?: boolean;
}
