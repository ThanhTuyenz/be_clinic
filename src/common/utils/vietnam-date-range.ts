import { BadRequestException } from '@nestjs/common';

const DAY_MS = 24 * 60 * 60 * 1000;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

/** UTC timestamp boundaries for a calendar day in Vietnam. */
export function vietnamDateRange(value?: string) {
  const dateKey = value ?? new Date(Date.now() + VN_OFFSET_MS).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new BadRequestException('Ngày đặt lịch không hợp lệ');
  }
  const midnightUtc = new Date(`${dateKey}T00:00:00.000Z`);
  if (Number.isNaN(midnightUtc.getTime()) || midnightUtc.toISOString().slice(0, 10) !== dateKey) {
    throw new BadRequestException('Ngày đặt lịch không hợp lệ');
  }
  const from = new Date(midnightUtc.getTime() - VN_OFFSET_MS);
  const to = new Date(from.getTime() + DAY_MS);
  return { from, to, dateKey };
}
