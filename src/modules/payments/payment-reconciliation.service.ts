import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../infrastructure/database/prisma/prisma.service.js';
import { BookingService } from '../bookings/booking.service.js';
import { PaymentService } from './payment.service.js';

@Injectable()
export class PaymentReconciliationService {
  private readonly inFlight = new Map<string, Promise<any>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentService,
    private readonly bookings: BookingService,
    private readonly config: ConfigService,
  ) {}

  private enabled(): boolean {
    return this.config.get<string>('PAYOS_RECONCILIATION_ENABLED') !== 'false'
      && ['PAYOS_CLIENT_ID', 'PAYOS_API_KEY', 'PAYOS_CHECKSUM_KEY'].every(key => Boolean(this.config.get<string>(key)?.trim()));
  }

  private sync(paymentId: string): Promise<any> {
    const existing = this.inFlight.get(paymentId);
    if (existing) return existing;
    const request = this.payments.syncPayosPaymentStatus(paymentId)
      .finally(() => this.inFlight.delete(paymentId));
    this.inFlight.set(paymentId, request);
    return request;
  }

  /** Verify with the provider before releasing a potentially paid reservation. */
  async expireHoldIfUnpaid(appointmentId: string): Promise<boolean> {
    const payment = await this.prisma.paymentTransaction.findFirst({
      where: {
        provider: 'PAYOS',
        invoice: { bookingOrder: { appointments: { some: { id: appointmentId } } } },
      },
      select: { id: true, status: true, invoice: { select: { status: true } } },
      orderBy: { createdAt: 'desc' },
    });
    if (payment) {
      if (payment.status === 'SUCCESS' || payment.invoice.status === 'PAID') return false;
      if (!this.enabled()) return false;
      try {
        const result = await this.sync(payment.id);
        // An unavailable gateway is not evidence of a failed payment.
        if (!result || !['PENDING', 'CANCELLED', 'EXPIRED'].includes(result.status)) return false;
      } catch {
        return false;
      }
    }
    return this.bookings.expireHold(appointmentId);
  }
}
