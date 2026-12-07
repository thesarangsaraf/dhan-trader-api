import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { OrdersService } from './orders.service';
import { PlaceOrderDto } from './dto/place-order.dto';
import { PlacePositionStopLossDto } from './dto/place-position-stop-loss.dto';
import { ModifyOrderDto } from './dto/modify-order.dto';
import { ExitPositionDto } from './dto/exit-position.dto';
import { GetTradeHistoryDto } from './dto/get-trade-history.dto';
import { GetLedgerDto } from './dto/get-ledger.dto';
import { Roles } from '../user-auth/roles.decorator';
import { UserRole } from '../user-auth/dto/create-user.dto';

@ApiTags('Orders', 'Trades')
@Controller('api')
export class OrdersController {
  constructor(
    private readonly ordersService: OrdersService,
  ) {}

  @Get('orders')
  @ApiOperation({ summary: 'Get live orders book from Dhan API' })
  @ApiResponse({ status: 200, description: 'List of executed, pending and cancelled orders' })
  @ApiResponse({ status: 502, description: 'Dhan API failure' })
  async getOrders() {
    return this.ordersService.getOrders();
  }

  @Post('orders')
  @Roles(UserRole.ADMIN)
  @HttpCode(201)
  @ApiOperation({ summary: 'Place a real live order on Dhan HQ API (Admin only)' })
  @ApiResponse({ status: 201, description: 'Order placed successfully on Dhan' })
  @ApiResponse({ status: 400, description: 'Dhan rejection or validation failure' })
  @ApiResponse({ status: 403, description: 'Forbidden - only admin users can place orders' })
  async placeOrder(@Body() dto: PlaceOrderDto) {
    return this.ordersService.placeOrder(dto);
  }

  @Delete('orders/:id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Cancel an order on Dhan HQ API (Admin only)' })
  @ApiParam({ name: 'id', description: 'Dhan Order ID' })
  @ApiResponse({ status: 200, description: 'Order cancelled' })
  @ApiResponse({ status: 400, description: 'Cancellation failed' })
  @ApiResponse({ status: 403, description: 'Forbidden - only admin users can cancel orders' })
  async cancelOrder(@Param('id') id: string) {
    return this.ordersService.cancelOrder(id);
  }

  @Put('orders/:id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Modify an open order (e.g. trail or update Stop Loss) on Dhan HQ API (Admin only)' })
  @ApiParam({ name: 'id', description: 'Dhan Order ID' })
  @ApiResponse({ status: 200, description: 'Order modified successfully on Dhan' })
  @ApiResponse({ status: 400, description: 'Validation failure or Dhan rejection' })
  @ApiResponse({ status: 403, description: 'Forbidden - only admin users can modify orders' })
  async modifyOrder(@Param('id') id: string, @Body() dto: ModifyOrderDto) {
    return this.ordersService.modifyOrder(id, dto);
  }

  @Get('positions')
  @ApiOperation({ summary: 'Get live open/closed positions and account funds from Dhan API' })
  @ApiResponse({ status: 200, description: 'Positions array, margin funds, and P&L summary' })
  @ApiResponse({ status: 502, description: 'Dhan API failure' })
  async getPositions() {
    return this.ordersService.getPositions();
  }

  @Post('positions/stop-loss')
  @Roles(UserRole.ADMIN)
  @HttpCode(201)
  @ApiOperation({ summary: 'Place a Stop Loss (SL / SL-M) order on an open F&O position (Admin only)' })
  @ApiResponse({ status: 201, description: 'Stop loss order placed successfully on Dhan' })
  @ApiResponse({ status: 400, description: 'Invalid stop loss parameters or no matching open F&O position' })
  @ApiResponse({ status: 403, description: 'Forbidden - only admin users can place stop loss orders' })
  async placePositionStopLoss(@Body() dto: PlacePositionStopLossDto) {
    return this.ordersService.placePositionStopLoss(dto);
  }

  @Post('positions/exit')
  @Roles(UserRole.ADMIN)
  @HttpCode(200)
  @ApiOperation({
    summary: 'Exit an open position at market price and cancel its open Stop Loss orders (Admin only)',
  })
  @ApiResponse({ status: 200, description: 'Position exited and any open SL orders cancelled' })
  @ApiResponse({ status: 400, description: 'No matching open position or exit rejected by Dhan' })
  @ApiResponse({ status: 403, description: 'Forbidden - only admin users can exit positions' })
  async exitPosition(@Body() dto: ExitPositionDto) {
    return this.ordersService.exitPosition(dto);
  }

  @Delete('positions')
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Square off all active open positions and cancel open day orders on Dhan (Admin only)',
  })
  @ApiResponse({ status: 200, description: 'All open positions exited and pending orders cancelled' })
  @ApiResponse({ status: 403, description: 'Forbidden - only admin users can square off positions' })
  @ApiResponse({ status: 502, description: 'Dhan API failure' })
  async squareOffAllPositions() {
    return this.ordersService.squareOffAllPositions();
  }

  @Get('funds')
  @ApiOperation({ summary: 'Get live Dhan account funds and available balance' })
  @ApiResponse({ status: 200, description: 'Account funds and available margin balance' })
  @ApiResponse({ status: 502, description: 'Dhan API failure' })
  async getFunds() {
    return this.ordersService.getFunds();
  }

  @Get('ledger')
  @ApiOperation({
    summary: 'Get Dhan account financial ledger statement (pay-ins, payouts, bills, DP/interest charges)',
  })
  @ApiResponse({ status: 200, description: 'Account ledger entries and cash-flow summary' })
  @ApiResponse({ status: 502, description: 'Dhan API failure' })
  async getLedgerReport(@Query() query: GetLedgerDto) {
    return this.ordersService.getLedgerReport(query);
  }

  @Get('trades/history')
  @ApiOperation({ summary: 'Get historical trade book by financial year or custom dates with invested values' })
  @ApiResponse({ status: 200, description: 'Historical trades list and turnover/investment summary' })
  @ApiResponse({ status: 502, description: 'Dhan API failure' })
  async getTradeHistory(@Query() query: GetTradeHistoryDto) {
    return this.ordersService.getTradeHistory(query);
  }
}
