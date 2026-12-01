import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../infrastructure/database/prisma/prisma.service.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { normalizeSearch, parseSearchIntent } from '../../common/utils/search-query.js';
import { CLINIC_SESSIONS } from '../../common/constants/clinic-sessions.js';
import { BookingFlowService } from '../bookings/booking-flow.service.js';
import { PackagesService } from '../catalog/packages.service.js';
import { PaymentService } from '../payments/payment.service.js';
import type { AiAgentChatResponse } from './dtos/ai-chat.dto.js';
import type { ScheduleState } from './types/ai-schedule-state.js';

export type AiChatState = Pick<
  AiAgentChatResponse,
  'proposal' | 'proposedPackages' | 'doctors' | 'showAppointments' | 'paymentStatus'
>;

export type ClinicCatalog = {
  branches: Array<{ id: number; code: string; name: string }>;
  specialties: Array<{ id: number; name: string }>;
  bookingMethods: Array<{ id: number; code: string; name: string }>;
};

const PROPOSAL_TTL_MS = 15 * 60_000;

const PAYMENT_INVOICE_SELECT = {
  totalAmount: true,
  status: true,
  payments: {
    orderBy: { createdAt: 'desc' as const },
    select: { id: true, status: true, amount: true, provider: true, providerTransactionId: true, rawPayload: true },
  },
} satisfies Prisma.InvoiceSelect;

const PAYMENT_APPOINTMENT_SELECT = {
  id: true,
  bookingCode: true,
  status: true,
  holdExpiresAt: true,
  bookingOrderId: true,
  bookingOrder: { select: { invoice: { select: PAYMENT_INVOICE_SELECT } } },
  statusHistories: { where: { toStatus: 'CANCELLED' as const }, orderBy: { createdAt: 'desc' as const }, take: 1, select: { reason: true } },
} satisfies Prisma.AppointmentSelect;

const PAYMENT_LABELS = {
  PAID: 'Đã thanh toán',
  PENDING: 'Chờ thanh toán',
  UNPAID: 'Chưa thanh toán',
  CANCELLED: 'Đã hủy',
  EXPIRED: 'Đã hết hạn',
  FAILED: 'Thanh toán chưa thành công',
  MANUAL_REVIEW: 'Giao dịch đang chờ kiểm tra',
  REFUND_REQUIRED: 'Yêu cầu hoàn tiền đang chờ xử lý',
  REFUNDED: 'Đã hoàn tiền theo chính sách',
  NOT_REFUNDABLE: 'Lịch đã hủy, không hoàn tiền theo chính sách',
  AWAITING_RECONCILIATION: 'Đã hết thời gian giữ chỗ, hệ thống đang đối soát thanh toán',
} as const;

export interface AiPaymentStatusResult {
  appointmentId: string;
  bookingCode: string | null;
  appointmentStatus: string;
  status: keyof typeof PAYMENT_LABELS;
  label: string;
  invoiceTotal: number | null;
  paymentAmount: number | null;
  scope: 'APPOINTMENT' | 'BOOKING_ORDER';
  checkedAt: string;
  freshness: 'DATABASE' | 'GATEWAY_SYNCED' | 'GATEWAY_UNAVAILABLE';
}

/**
 * Thực thi các nghiệp vụ tra cứu dữ liệu (gói khám, bác sĩ, slot trống, thanh toán, chính sách) cho trợ lý AI.
 */
@Injectable()
export class AiToolsService {
  private readonly logger = new Logger(AiToolsService.name);
  private catalogCache?: { value: ClinicCatalog; expiresAt: number };
  private catalogInFlight?: Promise<ClinicCatalog>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly flow: BookingFlowService,
    private readonly packages: PackagesService,
    private readonly payments: PaymentService,
  ) { }

  getBookingDateRangeNotice(): string {
    return this.flow.getBookingDateRange().notice;
  }

  async getClinicCatalog(): Promise<ClinicCatalog> {
    if (this.catalogCache && this.catalogCache.expiresAt > Date.now()) return this.catalogCache.value;
    if (this.catalogInFlight) return this.catalogInFlight;
    const request = this.loadClinicCatalog().finally(() => { this.catalogInFlight = undefined; });
    this.catalogInFlight = request;
    return request;
  }

  private async loadClinicCatalog(): Promise<ClinicCatalog> {
    const cacheKey = 'ai:clinic-catalog:v1';
    if (this.redis.isEnabled()) {
      const cached = await this.redis.get<ClinicCatalog>(cacheKey).catch(() => null);
      if (cached) {
        // Respect the remaining Redis TTL instead of extending stale metadata.
        const ttl = await this.redis.getTtl(cacheKey).catch(() => 0);
        if (ttl > 0) this.catalogCache = { value: cached, expiresAt: Date.now() + Math.min(ttl, 60) * 1000 };
        return cached;
      }
    }
    // A catalog lookup needs IDs and labels, not the booking-init package and schedule payloads.
    const [branches, specialties, bookingMethods] = await Promise.all([
      this.prisma.branch.findMany({
        where: { isActive: true, bookingMethods: { some: { isEnabled: true, bookingMethod: { isActive: true } } } },
        select: { id: true, code: true, name: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.specialty.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      this.prisma.bookingMethod.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true } }),
    ]);
    const catalog = { branches, specialties, bookingMethods };
    this.catalogCache = { value: catalog, expiresAt: Date.now() + 60_000 };
    if (this.redis.isEnabled()) await this.redis.set(cacheKey, catalog, 60).catch(() => { });
    return catalog;
  }

  async lookupPaymentStatus(
    state: AiChatState,
    userId?: string,
    appointmentReference?: string | null,
    refresh = true,
  ): Promise<string> {
    const startedAt = Date.now();
    try {
      state.paymentStatus = undefined;
      if (!userId || !appointmentReference) {
        state.showAppointments = true;
        return 'Bạn có thể xem trạng thái thanh toán trên các thẻ lịch khám dưới đây. Đăng nhập nếu bạn chưa đăng nhập.';
      }
      state.paymentStatus = await this.resolvePaymentStatus(userId, appointmentReference, refresh);
      state.showAppointments = false;
      const payment = state.paymentStatus;
      return `Lịch hẹn ${payment.bookingCode || payment.appointmentId}: ${payment.label}.`
        + (payment.freshness === 'GATEWAY_UNAVAILABLE' ? ' Chưa đồng bộ được với PayOS; đây là trạng thái hệ thống đang ghi nhận.' : '');
    } finally {
      this.logger.debug({ event: 'ai_action_completed', action: 'lookupPaymentStatus', durationMs: Date.now() - startedAt });
    }
  }

  private async resolvePaymentStatus(userId: string, reference: string, refresh = true): Promise<AiPaymentStatusResult> {
    const value = reference.trim();
    if (!value || value.length > 100) throw new BadRequestException('Vui lòng chọn lịch hẹn hoặc cung cấp mã lịch hẹn hợp lệ.');
    const where: Prisma.AppointmentWhereInput = {
      ...(isUUID(value) ? { id: value } : { bookingCode: { equals: value, mode: 'insensitive' } }),
      OR: [{ patientProfile: { accountId: userId } }, { bookingOrder: { accountId: userId } }],
    };
    const read = () => this.prisma.appointment.findFirst({ where, select: PAYMENT_APPOINTMENT_SELECT });
    let row = await read();
    if (!row) throw new NotFoundException('Không tìm thấy lịch hẹn thuộc tài khoản của bạn.');
    let invoice = row.bookingOrder.invoice;
    let freshness: AiPaymentStatusResult['freshness'] = 'DATABASE';
    const pending = invoice?.payments.find(payment => payment.provider === 'PAYOS'
      && payment.providerTransactionId && ['PENDING', 'FAILED'].includes(payment.status));
    // Ownership is established before contacting the gateway. Never create a link or move money here.
    if (refresh && pending && invoice?.status === 'UNPAID') {
      try {
        const sync = await this.payments.syncPayosPaymentStatus(pending.id, userId);
        freshness = sync?.success ? 'GATEWAY_SYNCED' : 'GATEWAY_UNAVAILABLE';
      } catch { freshness = 'GATEWAY_UNAVAILABLE'; }
      if (freshness === 'GATEWAY_SYNCED') {
        row = await read();
        if (!row) throw new NotFoundException('Không tìm thấy lịch hẹn thuộc tài khoản của bạn.');
        invoice = row.bookingOrder.invoice;
      }
    }
    const payments = invoice?.payments ?? [];
    const getRefundRequests = (rawPayload: unknown) => {
      const payload = rawPayload as Record<string, unknown> | null;
      return payload?.appointmentRefunds as Record<string, { approvalStatus?: string }> | undefined;
    };
    const notRefundable = payments.some(payment => getRefundRequests(payment.rawPayload)?.[row.id]?.approvalStatus === 'NOT_ELIGIBLE');
    const refund = payments.find(payment => {
      if (!['REFUND_REQUIRED', 'REFUNDED'].includes(payment.status)) return false;
      if (!row.bookingOrderId) return true;
      const requests = getRefundRequests(payment.rawPayload);
      // One member requesting a refund must not label the whole family's appointments as refunded.
      return !requests || (typeof requests === 'object' && Object.hasOwn(requests, row.id));
    });
    const status = this.derivePaymentStatus(row, invoice?.status, payments, notRefundable, refund?.status);
    const payment = refund ?? payments.find(item => ['SUCCESS', 'REFUND_REQUIRED', 'REFUNDED', 'PENDING'].includes(item.status));
    return {
      appointmentId: row.id, bookingCode: row.bookingCode, appointmentStatus: row.status,
      status, label: PAYMENT_LABELS[status], invoiceTotal: invoice ? Number(invoice.totalAmount) : null,
      paymentAmount: payment ? Number(payment.amount) : null, scope: row.bookingOrderId ? 'BOOKING_ORDER' : 'APPOINTMENT',
      checkedAt: new Date().toISOString(), freshness,
    };
  }

  private derivePaymentStatus(
    row: { status: string; holdExpiresAt: Date | null; statusHistories: Array<{ reason: string | null }> },
    invoiceStatus: string | undefined,
    payments: Array<{ status: string }>,
    notRefundable: boolean,
    refundStatus?: string,
  ): AiPaymentStatusResult['status'] {
    if (notRefundable) return 'NOT_REFUNDABLE';
    if (refundStatus) return refundStatus as 'REFUND_REQUIRED' | 'REFUNDED';
    if (invoiceStatus === 'REFUNDED') return 'REFUNDED';
    if (invoiceStatus === 'PAID') return 'PAID';
    if (payments.some(payment => ['SUCCESS', 'LATE_SUCCESS', 'MANUAL_REVIEW'].includes(payment.status))) return 'MANUAL_REVIEW';
    if (row.status === 'CANCELLED') return row.statusHistories[0]?.reason === 'PAYMENT_HOLD_TIMEOUT' ? 'EXPIRED' : 'CANCELLED';
    if (invoiceStatus === 'CANCELLED') return 'CANCELLED';
    if (row.status === 'HOLD' && row.holdExpiresAt && row.holdExpiresAt.getTime() <= Date.now()) return 'AWAITING_RECONCILIATION';
    if (payments.some(payment => payment.status === 'PENDING')) return 'PENDING';
    if (payments[0]?.status === 'FAILED') return 'FAILED';
    if (payments[0]?.status === 'EXPIRED') return 'EXPIRED';
    return 'UNPAID';
  }

  async searchServicePackages(
    params: { query: string; branchId?: number | null; bookingMethodCode?: string | null },
    state: AiChatState,
    requestText?: string,
  ): Promise<string> {
    const startedAt = Date.now();
    try {
      state.doctors = [];
      const query = params.query.trim().slice(0, 200);
      if (!query) throw new BadRequestException('Thiếu từ khóa tìm dịch vụ.');
      const catalog = await this.getClinicCatalog();

      const text = ` ${parseSearchIntent(query).text.normalize('NFC').toLowerCase()} `;
      const exactMatches = catalog.specialties.filter(specialty =>
        text.includes(` ${specialty.name.normalize('NFC').toLowerCase().trim()} `));
      const normalizedText = ` ${normalizeSearch(query)} `;
      const matches = exactMatches.length
        ? exactMatches
        : catalog.specialties.filter(specialty => normalizedText.includes(` ${normalizeSearch(specialty.name)} `));
      const specialtyId = matches.length === 1 ? String(matches[0].id) : undefined;
      const rawContext = `${requestText || ''} ${query}`.normalize('NFC').toLowerCase();
      const explicitMethod = params.bookingMethodCode;
      const bookingMethodCode =
        explicitMethod === 'AFTER_HOURS' || explicitMethod === 'SPECIALTY_EXAM' || explicitMethod === 'HEALTH_PACKAGE'
          ? explicitMethod
          : rawContext.includes('ngoài giờ')
            ? 'AFTER_HOURS'
            : rawContext.includes('trong giờ')
              ? 'SPECIALTY_EXAM'
              : undefined;
      const data = await this.packages.getPackages({
        search: query,
        branchId: params.branchId ?? undefined,
        specialtyId,
        bookingMethodCode,
        limit: 6,
        searchMode: 'lexical',
      });
      state.proposedPackages = data.data.map(pkg => {
        const branchIds = new Set(pkg.bookingMethods?.map(method => method.branchId) || []);
        if (pkg.branchId) branchIds.add(pkg.branchId);
        return {
          id: pkg.id, code: pkg.code, name: pkg.name, price: pkg.price,
          description: pkg.description || undefined, branchId: pkg.branchId,
          specialtyId: pkg.specialtyId, bookingMethodCode: pkg.bookingMethod?.code,
          branches: catalog.branches.filter(branch => branchIds.has(branch.id)).map(branch => ({
            id: branch.id, name: branch.name,
            receptionHours: CLINIC_SESSIONS.flatMap(session => {
              const days = [...new Set<number>(pkg.receptionSchedules
                .filter(day => day.branchId === branch.id && day.sessions.includes(session.code))
                .map(day => day.dayOfWeek))].sort((a, b) => (a + 6) % 7 - (b + 6) % 7);
              return days.length ? [{ days, startTime: session.start, endTime: session.end }] : [];
            }),
          })),
        };
      });
      state.proposal = null;
      return state.proposedPackages.length
        ? 'Dưới đây là các gói khám khớp yêu cầu tìm kiếm. Bấm “Đặt lịch” để chọn hồ sơ, ngày và giờ khám.'
        : 'Chưa tìm thấy gói khám khớp yêu cầu. Bạn có thể tìm bằng tên dịch vụ hoặc cơ sở.';
    } finally {
      this.logger.debug({ event: 'ai_action_completed', action: 'searchServicePackages', durationMs: Date.now() - startedAt });
    }
  }

  async searchDoctors(
    params: {
      query?: string | null;
      specialtyName?: string | null;
      branchId?: number | null;
      bookingMethodCode?: 'CONSULTATION' | 'ONLINE_CONSULTATION' | null;
    },
    state: AiChatState,
    requestText?: string,
  ): Promise<string> {
    const startedAt = Date.now();
    try {
      state.proposedPackages = [];
      state.doctors = [];
      state.proposal = null;
      const catalog = await this.getClinicCatalog();
      const words = (text: string) => ` ${text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
      const rawQuery = (params.query || '').trim().slice(0, 200);
      const specialtyName = (params.specialtyName || '').trim().slice(0, 200);
      const matchSpecialties = (source: string, exact = false, ascii = false) => {
        if (!source) return [];
        return catalog.specialties.filter(s => {
          const target = ascii ? normalizeSearch(s.name) : words(s.name);
          const input = ascii ? normalizeSearch(source) : words(source);
          return exact ? input === target : input.includes(target);
        });
      };
      const byQuery = matchSpecialties(rawQuery);
      const requested = [
        matchSpecialties(requestText || ''),
        matchSpecialties(specialtyName, true),
        matchSpecialties(specialtyName, true, true),
        byQuery,
      ].find(list => list.length) || [];
      if (!requested.length && (specialtyName || /chuyên\s*khoa|\bkhoa\s/iu.test(requestText || ''))) {
        return 'Chưa xác định được chuyên khoa bạn yêu cầu trong danh mục. Bạn có thể tìm bằng tên chuyên khoa cụ thể; mình sẽ không thay bằng bác sĩ khoa khác.';
      }
      const specialtyIds = new Set(requested.map(specialty => specialty.id));
      const bookingMethodCode = params.bookingMethodCode === 'ONLINE_CONSULTATION' ? 'ONLINE_CONSULTATION' as const : 'CONSULTATION' as const;
      const data = await this.flow.getBookingInit({
        flow: bookingMethodCode === 'ONLINE_CONSULTATION' ? 'online' : 'doctor',
        branchId: params.branchId ? String(params.branchId) : undefined,
        specialtyId: requested.length === 1 ? String(requested[0].id) : undefined,
      });
      let query = normalizeSearch(rawQuery);
      if (byQuery.length) {
        for (const specialty of byQuery) query = ` ${query} `.replace(` ${normalizeSearch(specialty.name)} `, ' ').trim();
        query = query.replace(/\b(goi y|cho toi|cho minh|mot so|1 so|bac si|chuyen khoa|khoa|tim kiem|tim|kham|giup|ve|nao|gioi)\b/g, ' ').replace(/\s+/g, ' ').trim();
      }
      const doctors = 'doctors' in data ? data.doctors : [];
      state.doctors = doctors.filter(doc => (!specialtyIds.size || doc.specialties.some(specialty => specialtyIds.has(specialty.id)))
        && (!query || normalizeSearch(doc.fullName).includes(query))).slice(0, 6).map(doc => ({
          id: doc.id, fullName: doc.fullName, title: doc.academicRank || undefined,
          avatarUrl: doc.avatarUrl || null,
          specialtyName: specialtyIds.size ? doc.specialties.filter(specialty => specialtyIds.has(specialty.id)).map(specialty => specialty.name).join(', ') : doc.specialtyName,
          branchId: 'branchId' in doc && typeof doc.branchId === 'number' ? doc.branchId : params.branchId ?? undefined,
          branchName: 'branches' in doc ? doc.branches[0]?.name || '' : data.selectedBranch?.name || '',
          consultationFee: bookingMethodCode === 'ONLINE_CONSULTATION' ? doc.onlineConsultationFee : doc.consultationFee,
          bookingMethodCode,
        }));
      return state.doctors.length
        ? `Dưới đây là các bác sĩ${requested.length ? ' chuyên khoa ' + requested.map(specialty => specialty.name).join(', ') : ''} khớp yêu cầu tìm kiếm.`
        : requested.length ? `Chưa tìm thấy bác sĩ chuyên khoa ${requested.map(specialty => specialty.name).join(', ')} đáp ứng các điều kiện bạn chọn. Bạn có thể đổi cơ sở hoặc hình thức khám.`
          : 'Chưa tìm thấy bác sĩ khớp yêu cầu. Bạn có thể tìm theo tên, chuyên khoa hoặc cơ sở.';
    } finally {
      this.logger.debug({ event: 'ai_action_completed', action: 'searchDoctors', durationMs: Date.now() - startedAt });
    }
  }

  async getClinicInfoAndPolicies(branchName?: string, topic = 'ALL'): Promise<string> {
    const sections: string[] = [];
    if (topic === 'BRANCHES' || topic === 'ALL' || branchName) {
      const branches = await this.prisma.branch.findMany({
        where: { isActive: true },
        select: { name: true, code: true, address: true, ward: true, district: true, province: true, phoneNumber: true, email: true, operatingHours: true, openTime: true, closeTime: true },
        orderBy: { name: 'asc' },
      });
      const query = normalizeSearch(branchName || '');
      const matched = query ? branches.filter(b => normalizeSearch(b.name).includes(query) || normalizeSearch(b.code) === query) : branches;
      const list = matched.length ? matched : branches;
      const branchLines = list.map(branch => {
        const address = [branch.address, branch.ward, branch.district, branch.province]
          .filter((part): part is string => Boolean(part?.trim()))
          .join(', ');
        const hours = branch.operatingHours || (branch.openTime && branch.closeTime ? `${branch.openTime}–${branch.closeTime}` : 'Sáng 07:30–11:30 · Chiều 13:30–17:00 · Tối 17:00–20:30');
        const details = [
          address ? `Địa chỉ: ${address}` : null,
          branch.phoneNumber ? `Hotline: ${branch.phoneNumber}` : null,
          branch.email ? `Email: ${branch.email}` : null,
          `Giờ mở cửa: ${hours}`,
        ].filter(Boolean);
        return `- **${branch.name}**: ${details.join(' · ')}`;
      });
      if (branchLines.length) {
        const prefix = query && !matched.length ? `Chưa tìm thấy cơ sở khớp "${branchName}". Thông tin các cơ sở hiện có:\n` : '**Thông tin cơ sở VitaCare:**\n';
        sections.push(prefix + branchLines.join('\n'));
      }
    }

    if (topic === 'REFUND_CANCEL' || topic === 'ALL') {
      sections.push(
        '**Chính sách đổi/hủy lịch & hoàn tiền:**\n'
        + '- Đổi lịch giữ nguyên bác sĩ, cơ sở, dịch vụ và hình thức khám, tối đa **2 lần** (hệ thống kiểm tra điều kiện thời gian khi xác nhận).\n'
        + '- Bệnh nhân hủy trước giờ khám từ 24 giờ được tự duyệt hoàn 95%; từ 2 đến dưới 24 giờ được tự duyệt hoàn 80% khoản thực trả sau giảm giá của lịch bị hủy. Dưới 2 giờ hoặc thiếu dữ liệu tính tiền: không hoàn tiền, không xét duyệt thủ công.\n'
        + '- Khi hủy lịch, bệnh nhân phải chọn lý do trong danh sách có sẵn trên giao diện, không nhập lý do tự do.\n'
        + '- Số tiền cụ thể được hiển thị trong hộp thoại trước khi xác nhận hủy. Tự duyệt khoản hoàn chưa có nghĩa là đã chuyển tiền; nhân viên sẽ thực hiện hoàn tiền sau đó.\n'
        + '- Để thao tác hoặc theo dõi trạng thái hoàn tiền, bạn mở danh sách lịch hẹn trong chat hoặc tra cứu trạng thái thanh toán.',
      );
    }

    if (topic === 'INSURANCE' || topic === 'ALL') {
      sections.push(
        '**Chính sách bảo hiểm:**\n'
        + '- Hệ thống đặt lịch trực tuyến hiện thanh toán trực tiếp qua VietQR PayOS và chưa hỗ trợ giảm trừ bảo hiểm tự động online.\n'
        + '- Bạn vui lòng mang theo thẻ BHYT hoặc giấy tờ bảo hiểm khi đến khám để lễ tân cơ sở kiểm tra và hướng dẫn áp dụng (nếu dịch vụ hỗ trợ).',
      );
    }

    if (topic === 'PAYMENT_BOOKING' || topic === 'ALL') {
      sections.push(
        '**Quy định đặt lịch & thanh toán:**\n'
        + `- ${this.flow.getBookingDateRange().notice}\n`
        + '- Sau khi xác nhận trên thẻ đề xuất, hệ thống giữ chỗ và tạo mã **VietQR PayOS**; hệ thống tự động đối soát và báo kết quả ngay trong khung chat.',
      );
    }

    return sections.join('\n\n') || 'Hiện chưa có thông tin phù hợp. Bạn có thể liên hệ trực tiếp cơ sở VitaCare để được hỗ trợ.';
  }

  async searchAvailableSlots(schedule: ScheduleState, state: AiChatState): Promise<void> {
    const startedAt = Date.now();
    try {
      state.proposal = null;
      const dto = {
        branchId: schedule.branchId,
        bookingMethodCode: schedule.bookingMethodCode,
        doctorId: schedule.doctorId || undefined,
        servicePackageId: schedule.servicePackageId || undefined,
        date: schedule.date || undefined,
      };
      const data = await this.flow.getBookingSlots(dto);
      const slot = data.slots.find(item => !item.isFull && (!schedule.period || item.period === schedule.period)
        && (!schedule.startTime || item.startTime === schedule.startTime));
      const doctor = slot?.doctors.find(doc => doc.remainingSlots > 0 && (!dto.doctorId || doc.doctorId === dto.doctorId));
      if (!slot || !doctor) return;
      const [branch, pkg] = await Promise.all([
        this.prisma.branch.findUnique({ where: { id: dto.branchId }, select: { name: true } }),
        dto.servicePackageId ? this.prisma.servicePackage.findUnique({ where: { id: dto.servicePackageId }, select: { id: true, name: true, price: true, specialtyId: true } }) : null,
      ]);
      state.proposal = {
        id: randomUUID(), expiresAt: new Date(Date.now() + PROPOSAL_TTL_MS).toISOString(), bookingMethodCode: dto.bookingMethodCode,
        slotId: doctor.slotId, doctorId: doctor.doctorId, doctorName: doctor.doctorName,
        specialtyId: pkg?.specialtyId ?? undefined,
        specialtyName: state.doctors?.find(item => item.id === doctor.doctorId)?.specialtyName || '',
        branchId: dto.branchId, branchName: branch?.name || '', date: data.date!,
        startTime: slot.startTime, endTime: slot.endTime, servicePackageId: pkg?.id, packageName: pkg?.name,
        fee: pkg ? Number(pkg.price) : dto.bookingMethodCode === 'ONLINE_CONSULTATION' ? doctor.onlineConsultationFee : doctor.consultationFee,
      };
    } finally {
      this.logger.debug({ event: 'ai_action_completed', action: 'searchAvailableSlots', durationMs: Date.now() - startedAt });
    }
  }
}
