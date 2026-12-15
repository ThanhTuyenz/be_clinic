import { BadRequestException } from '@nestjs/common';

/** Appointment dates are PostgreSQL DATE values; only the current time needs UTC+7. */
export function assertCheckInDate(appointment: {
  receptionSlot?: { date: Date } | null;
  scheduleSlot?: { schedule: { workDate: Date } } | null;
}, now = new Date()) {
  const date = appointment.receptionSlot?.date ?? appointment.scheduleSlot?.schedule.workDate;
  if (!date || Number.isNaN(date.getTime())) {
    throw new BadRequestException('Lịch hẹn chưa có ngày khám hợp lệ để check-in.');
  }
  const today = new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (date.toISOString().slice(0, 10) !== today) {
    throw new BadRequestException('Chỉ được check-in trong đúng ngày khám theo giờ Việt Nam.');
  }
}
