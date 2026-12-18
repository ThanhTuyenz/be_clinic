import { BadRequestException, ConflictException } from '@nestjs/common';
import { AppointmentStatus, Prisma } from '@prisma/client';
import type { PrismaService } from '../../../infrastructure/database/prisma/prisma.service.js';
import { releaseVoucherUsage } from '../../vouchers/vouchers.service.js';

export function appointmentTransaction<T>(prisma: PrismaService, execute: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(execute, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch((error: unknown) => {
    const err = error as any;
    const code = String(err?.code ?? '');
    const originalCode = String(err?.meta?.driverAdapterError?.cause?.originalCode ?? err?.cause?.originalCode ?? '');
    const message = String(err?.message ?? '').toLowerCase();
    if (
      ['P2002', 'P2034', '40001', '23505'].includes(code) ||
      ['40001', '40P01', '23505'].includes(originalCode) ||
      message.includes('could not serialize access') ||
      message.includes('write conflict') ||
      message.includes('deadlock detected')
    ) {
      throw new ConflictException('Lịch hẹn vừa được cập nhật hoặc bị trùng. Vui lòng tải lại và thử lại.');
    }
    throw error;
  });
}

/** Called after a successful cancellation claim, within the same transaction. */
export async function releaseCancelledHoldVoucher(
  tx: Prisma.TransactionClient,
  appointment: { id: string; status: AppointmentStatus; bookingOrderId: string },
  refundRequested: boolean,
) {
  if (appointment.status !== 'HOLD' || refundRequested) return;
  // Keep consumed vouchers for paid orders, including manually recorded payments.
  const paid = await tx.invoice.findFirst({
    where: { status: 'PAID', bookingOrder: { appointments: { some: { id: appointment.id } } } },
    select: { id: true },
  });
  if (paid) return;
  if (await tx.appointment.count({
    where: { bookingOrderId: appointment.bookingOrderId, status: { not: 'CANCELLED' } },
  })) throw new BadRequestException('Đơn gia đình chưa thanh toán cần được hủy toàn bộ tại bước thanh toán. Không thể hủy riêng một thành viên khi hóa đơn chưa thay đổi.');
  await tx.invoice.updateMany({ where: { bookingOrderId: appointment.bookingOrderId, status: 'UNPAID' }, data: { status: 'CANCELLED' } });
  await tx.paymentTransaction.updateMany({ where: { invoice: { bookingOrderId: appointment.bookingOrderId }, status: 'PENDING' }, data: { status: 'CANCELLED' } });
  await releaseVoucherUsage(tx, { bookingOrderId: appointment.bookingOrderId });
}
