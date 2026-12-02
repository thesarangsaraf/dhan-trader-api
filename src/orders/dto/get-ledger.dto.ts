import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches } from 'class-validator';

export class GetLedgerDto {
  @ApiPropertyOptional({
    description: 'Financial year (e.g. "2026-2027", "2025-2026")',
    example: '2026-2027',
  })
  @IsOptional()
  @IsString()
  financialYear?: string;

  @ApiPropertyOptional({
    description: 'Start Date in YYYY-MM-DD format (overrides financialYear start)',
    example: '2026-04-01',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'fromDate must be in YYYY-MM-DD format' })
  fromDate?: string;

  @ApiPropertyOptional({
    description: 'End Date in YYYY-MM-DD format (overrides financialYear end)',
    example: '2026-12-02',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'toDate must be in YYYY-MM-DD format' })
  toDate?: string;
}
