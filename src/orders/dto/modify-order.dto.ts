import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsNumber, IsOptional, IsPositive, Min } from 'class-validator';

export class ModifyOrderDto {
  @ApiPropertyOptional({
    description: 'Order type',
    enum: ['LIMIT', 'MARKET', 'SL', 'SL-M'],
    example: 'SL',
  })
  @IsOptional()
  @IsIn(['LIMIT', 'MARKET', 'SL', 'SL-M'])
  orderType?: 'LIMIT' | 'MARKET' | 'SL' | 'SL-M';

  @ApiPropertyOptional({
    description: 'Updated order quantity',
    example: 50,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  quantity?: number;

  @ApiPropertyOptional({
    description: 'Updated limit price (0 for SL-M or MARKET)',
    example: 93.0,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  price?: number;

  @ApiPropertyOptional({
    description: 'Updated trigger price for SL / SL-M orders',
    example: 95.0,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  triggerPrice?: number;

  @ApiPropertyOptional({
    description: 'Order validity',
    enum: ['DAY', 'IOC'],
    default: 'DAY',
  })
  @IsOptional()
  @IsIn(['DAY', 'IOC'])
  validity?: 'DAY' | 'IOC';

  @ApiPropertyOptional({
    description: 'Disclosed quantity',
    example: 0,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  disclosedQuantity?: number;
}
