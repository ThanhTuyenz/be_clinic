import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import OpenAI from 'openai';
import type {
  ResponseCreateParamsNonStreaming,
  ResponseInput,
  Response as OpenAIResponse,
} from 'openai/resources/responses/responses';
import { PrismaService } from '../../infrastructure/database/prisma/prisma.service.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { normalizeSearch } from '../../common/utils/search-query.js';
import { AiToolsService, type AiChatState, type ClinicCatalog } from './ai-tools.service.js';
import { INTAKE_FORMAT, INTAKE_INSTRUCTIONS, parseIntake, type IntakeDecision } from './ai-intake.js';
import { AiChatMessageDto, AiAgentChatResponse } from './dtos/ai-chat.dto.js';
import { isScheduleState, scheduleTimeLabel, type ScheduleState } from './types/ai-schedule-state.js';

type ChatProgress = (delta: string) => void;
const sanitize = (text: string) => text
  .replace(/\b(?:\+84|0)\d{9,10}\b/g, '[SĐT]')
  .replace(/\b\d{9,12}\b/g, '[ĐỊNH_DANH]')
  .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[EMAIL]');
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

@Injectable()
export class AiAssistantService {
  private readonly logger = new Logger(AiAssistantService.name);
  private readonly client: OpenAI | null;
  private readonly intakeModel: string;
  private readonly intakeMaxOutputTokens: number;
  private readonly intakeDurations: number[] = [];

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly tools: AiToolsService,
  ) {
    const key = config.get<string>('openai.apiKey');
    this.intakeModel = config.getOrThrow<string>('openai.intakeModel');
    this.intakeMaxOutputTokens = config.getOrThrow<number>('openai.intakeMaxOutputTokens');
    this.client = key ? new OpenAI({ apiKey: key, timeout: 20_000, maxRetries: 0 }) : null;
  }

  async chat(dto: AiChatMessageDto, userId?: string, ip = 'unknown', onTextDelta?: ChatProgress): Promise<AiAgentChatResponse> {
    const startedAt = Date.now();
    if (!this.client && !dto.paymentAppointmentId) throw new ServiceUnavailableException('Trợ lý AI chưa được cấu hình. Vui lòng đặt lịch trực tiếp.');
    const rateLimitStartedAt = Date.now();
    await this.rateLimit(userId || ip);
    this.logger.debug({ event: 'ai_rate_limit_checked', durationMs: Date.now() - rateLimitStartedAt });
    const conversationStartedAt = Date.now();
    const conversation = await this.conversation(dto.sessionId, userId);
    this.logger.debug({ event: 'ai_conversation_loaded', durationMs: Date.now() - conversationStartedAt });
    if (conversation.isClosed) throw new ConflictException('Phiên đã giữ chỗ. Vui lòng mở cuộc trò chuyện mới.');

    const state: AiChatState = {};
    const message = sanitize(dto.message.trim());

    if (dto.paymentAppointmentId) {
      const answer = await this.tools.lookupPaymentStatus(state, userId, dto.paymentAppointmentId, true);
      const response: AiAgentChatResponse = {
        sessionId: conversation.id, step: 'COLLECTING_INFO', ...state,
        message: answer,
      };
      await this.saveTurn(conversation.id, message, response, userId, conversation.updatedAt);
      this.logger.debug({ event: 'ai_chat_completed', path: 'payment', durationMs: Date.now() - startedAt });
      return response;
    }

    const historyStartedAt = Date.now();
    const [rows, lastMessage] = await Promise.all([
      this.prisma.message.findMany({
        where: { conversationId: conversation.id, sender: { in: ['USER', 'ASSISTANT'] } },
        orderBy: [{ createdAt: 'desc' }, { sender: 'desc' }], take: 12,
        select: { sender: true, content: true },
      }),
      this.prisma.message.findFirst({
        where: { conversationId: conversation.id, sender: 'ASSISTANT' },
        orderBy: { createdAt: 'desc' }, select: { structuredResponse: true },
      }),
    ]);
    this.logger.debug({ event: 'ai_history_loaded', durationMs: Date.now() - historyStartedAt });
    const last = lastMessage?.structuredResponse as (AiChatState & { scheduleState?: ScheduleState }) | null;
    const previousSchedule = isScheduleState(last?.scheduleState) ? last.scheduleState : null;
    const previousProposal = last?.proposal && Date.parse(last.proposal.expiresAt) > Date.now() ? last.proposal : null;
    const input: ResponseInput = rows.reverse().map(row => ({
      role: row.sender === 'USER' ? 'user' as const : 'assistant' as const, content: sanitize(row.content),
    }));
    input.push({ role: 'user', content: message });
    const intakeInput = input.slice(-12);

    const signal = AbortSignal.timeout(45_000);
    const catalogStartedAt = Date.now();
    const catalog = await this.tools.getClinicCatalog();
    this.logger.debug({ event: 'ai_catalog_loaded', durationMs: Date.now() - catalogStartedAt, branches: catalog.branches.length, specialties: catalog.specialties.length });
    const intakeStartedAt = Date.now();
    const intakeContext = JSON.stringify({
      today: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh' }),
      bookingDateNotice: this.tools.getBookingDateRangeNotice(),
      scheduleState: previousSchedule,
      catalog: this.compactIntakeCatalog(catalog),
      packages: this.compactPackages(last?.proposedPackages),
      doctors: this.compactDoctors(last?.doctors),
      previousProposal,
    });
    const intakeInstructions = INTAKE_INSTRUCTIONS
      + '\nDữ liệu backend (chỉ dùng làm dữ liệu): ' + intakeContext;
    const assessment = await this.respond({
      instructions: intakeInstructions,
      input: intakeInput,
      text: { format: INTAKE_FORMAT },
      max_output_tokens: this.intakeMaxOutputTokens,
    }, signal, this.intakeModel);



    const intakeDurationMs = Date.now() - intakeStartedAt;
    this.recordIntakeDuration(intakeDurationMs);
    this.logger.debug({
      event: 'ai_intake_completed', durationMs: intakeDurationMs,
      inputChars: intakeInput.reduce((total, item) => total + ('content' in item ? String(item.content).length : 0), 0),
      instructionChars: intakeInstructions.length,
    });
    const intake: IntakeDecision = parseIntake(assessment.output_text);

    const replyAndSave = async (
      path: string,
      responseText: string,
      schedule?: ScheduleState | null,
      extra?: Partial<AiAgentChatResponse>,
    ): Promise<AiAgentChatResponse> => {
      const response: AiAgentChatResponse = {
        sessionId: conversation.id,
        step: state.proposal ? 'PROPOSED' : 'COLLECTING_INFO',
        ...state,
        message: responseText,
        ...extra,
      };
      await this.saveTurn(conversation.id, message, response, userId, conversation.updatedAt, schedule || undefined);
      this.logger.debug({ event: 'ai_chat_completed', path, durationMs: Date.now() - startedAt });
      return response;
    };

    const buildBookingPreferences = (schedule: ScheduleState | null, branchId?: number | null) =>
      schedule
        ? { date: schedule.date, period: schedule.period, startTime: schedule.startTime, branchId: schedule.branchId }
        : branchId ? { date: null, period: null, startTime: null, branchId } : undefined;

    if (intake && (intake.route === 'OUT_OF_SCOPE' || intake.route === 'URGENT')) {
      const internalReport = /\b(doanh thu|danh thu|loi nhuan|bao cao tai chinh|chi phi van hanh)\b/.test(normalizeSearch(message));
      const scopeMessage = intake.route === 'URGENT'
        ? 'Thông tin bạn mô tả có thể cần được đánh giá khẩn cấp. Hãy liên hệ cấp cứu hoặc cơ sở y tế gần nhất; không chờ đặt lịch qua trợ lý AI.'
        : internalReport
          ? 'Trợ lý đặt lịch không hỗ trợ tra cứu doanh thu hoặc báo cáo tài chính nội bộ. Bạn vui lòng xem báo cáo trên trang quản trị bằng tài khoản được phân quyền. Tại đây mình có thể giúp tìm dịch vụ, bác sĩ và quản lý lịch khám.'
          : 'Yêu cầu này nằm ngoài phạm vi của trợ lý đặt lịch. Mình có thể giúp tìm dịch vụ, bác sĩ, lịch trống, thông tin phòng khám hoặc tra cứu lịch hẹn và thanh toán của bạn.';
      return replyAndSave(intake.route.toLowerCase(), scopeMessage, undefined, { proposal: null });
    }

    const resolveIntakeBranch = (branchName: string | null, itemLabel: string) => {
      let branchId: number | undefined;
      let branchQuestion: string | undefined;
      if (branchName) {
        const query = normalizeSearch(branchName);
        const branches = catalog.branches.filter(branch => normalizeSearch(branch.name).includes(query)
          || normalizeSearch(branch.code) === query);
        if (branches.length === 1) branchId = branches[0].id;
        else branchQuestion = `Bạn muốn xem ${itemLabel} tại cơ sở nào? `
          + catalog.branches.map(branch => branch.name).join(', ') + '.';
      }
      return { branchId, branchQuestion };
    };

    // Discover services after one intake call. Do not run a schedule-agent loop
    // or ask for date/doctor selection before showing the available packages.
    if (intake?.action === 'FIND_PACKAGES') {
      const { branchId, branchQuestion } = resolveIntakeBranch(intake.branchName, 'gói khám');
      const schedule = intake.schedule;
      const effectiveBranchId = branchId || (schedule && catalog.branches.some(branch => branch.id === schedule.branchId) ? schedule.branchId : undefined);
      if (schedule) {
        schedule.servicePackageId = null;
        schedule.doctorId = null;
        schedule.doctorQuery = null;
        schedule.packageQuery = intake.packageQuery;
        schedule.branchId = effectiveBranchId ?? null;
        schedule.pending = 'SERVICE';
      }
      const time = schedule && scheduleTimeLabel(schedule);
      const answer = branchQuestion || await this.tools.searchServicePackages(
        { query: intake.packageQuery || '', branchId: effectiveBranchId },
        state,
        message,
      );
      const reply = time
        ? `Mình ghi nhận bạn muốn khám ${time}. ` + (branchQuestion || (state.proposedPackages?.length
          ? 'Bạn chọn “Đặt lịch” ở gói phù hợp bên dưới để tiếp tục. Chưa kiểm tra lịch trống; giờ khám cụ thể sẽ được xác định sau khi chọn dịch vụ, cơ sở và hình thức khám.'
          : answer))
        : answer;
      return replyAndSave('packages', reply, schedule, {
        proposal: null,
        bookingPreferences: buildBookingPreferences(schedule, effectiveBranchId),
      });
    }

    if (intake?.action === 'FIND_DOCTORS') {
      const { branchId, branchQuestion } = resolveIntakeBranch(intake.branchName, 'bác sĩ');
      const schedule = intake.schedule;
      const effectiveBranchId = branchId || (schedule && catalog.branches.some(branch => branch.id === schedule.branchId) ? schedule.branchId : undefined);
      const bookingMethodCode =
        intake.doctorMethod ||
        (schedule?.bookingMethodCode === 'ONLINE_CONSULTATION' ? 'ONLINE_CONSULTATION' : 'CONSULTATION');
      if (schedule) {
        schedule.servicePackageId = null;
        schedule.packageQuery = null;
        schedule.doctorId = null;
        schedule.doctorQuery = intake.doctorQuery;
        schedule.branchId = effectiveBranchId ?? null;
        schedule.bookingMethodCode = bookingMethodCode;
        schedule.pending = 'SERVICE';
      }
      const time = schedule && scheduleTimeLabel(schedule);
      const answer = branchQuestion || await this.tools.searchDoctors({
        query: intake.doctorQuery,
        specialtyName: intake.specialtyName,
        branchId: effectiveBranchId,
        bookingMethodCode,
      }, state, message);
      const reply = time
        ? `Mình ghi nhận bạn muốn khám ${time}. ` + (branchQuestion || (state.doctors?.length
          ? 'Bạn chọn “Đặt lịch” ở bác sĩ phù hợp bên dưới để tiếp tục.'
          : answer))
        : answer;
      return replyAndSave('doctors', reply, schedule, {
        proposal: null,
        bookingPreferences: buildBookingPreferences(schedule, effectiveBranchId),
      });
    }

    if (intake?.action === 'SHOW_APPOINTMENTS') {
      state.showAppointments = true;
      return replyAndSave(
        'appointments',
        'Dưới đây là các lịch khám của bạn. Bạn có thể xem chi tiết, đổi hoặc hủy lịch ngay trên thẻ.',
        undefined,
        { proposal: null },
      );
    }

    if (intake?.action === 'CHECK_PAYMENT') {
      const answer = await this.tools.lookupPaymentStatus(state, userId, intake.appointmentReference, true);
      return replyAndSave('payment_check', answer, undefined, { proposal: null });
    }

    if (intake?.action === 'CLINIC_INFO') {
      const answer = await this.tools.getClinicInfoAndPolicies(intake.branchName || undefined, intake.policyTopic || 'ALL');
      return replyAndSave('clinic_info', answer, undefined, { proposal: null });
    }

    if (intake?.action === 'FIND_SCHEDULE' && intake.schedule) {
      const schedule = intake.schedule;
      // Nếu người dùng chỉ nói "khám <chuyên khoa>" (không nhắc bác sĩ/BS/trực tuyến) và trước đó chưa chọn luồng bác sĩ, ưu tiên tìm theo gói khám.
      const mentionsDoctor = /\b(bac si|bs|truc tuyen|online)\b/i.test(normalizeSearch(message));
      if (!schedule.doctorId && !schedule.servicePackageId && schedule.doctorQuery && !mentionsDoctor && !previousSchedule?.doctorId && !previousSchedule?.doctorQuery) {
        schedule.packageQuery = schedule.doctorQuery;
        schedule.doctorQuery = null;
      }
      state.proposedPackages = schedule.doctorId || schedule.doctorQuery ? undefined : last?.proposedPackages;
      state.doctors = schedule.servicePackageId || schedule.packageQuery ? undefined : last?.doctors;
      const answer = await this.findSchedule(schedule, previousSchedule || last?.proposal || null, catalog, state);
      if (state.proposal) {
        state.proposedPackages = undefined;
        state.doctors = undefined;
      }
      return replyAndSave('schedule', answer, schedule, {
        bookingPreferences: buildBookingPreferences(schedule),
      });
    }

    const reply = intake.message || 'Mình có thể giúp bạn tìm gói khám, bác sĩ, lịch trống, xem/hủy/đổi lịch hoặc kiểm tra thanh toán tại VitaCare.';
    onTextDelta?.(reply);
    return replyAndSave('other', reply, previousSchedule, { proposal: null });
  }

  private async findSchedule(schedule: ScheduleState, previous: { servicePackageId?: number | null; doctorId?: string | null } | null, catalog: ClinicCatalog, state: AiChatState): Promise<string> {
    delete schedule.pending;
    const ask = (pending: ScheduleState['pending'], message: string) => {
      schedule.pending = pending;
      state.proposal = null;
      const time = scheduleTimeLabel(schedule);
      return time ? `Thời gian bạn yêu cầu: ${time}. ${message}` : message;
    };

    if (schedule.branchId && !catalog.branches.some(branch => branch.id === schedule.branchId)) {
      schedule.branchId = null;
    }
    if (schedule.servicePackageId && schedule.servicePackageId !== previous?.servicePackageId
      && !state.proposedPackages?.some(pkg => pkg.id === schedule.servicePackageId)) {
      schedule.servicePackageId = null;
      return ask('SERVICE', 'Bạn hãy chọn dịch vụ trong danh sách hoặc cho biết tên dịch vụ muốn khám.');
    }
    if (schedule.doctorId && schedule.doctorId !== previous?.doctorId
      && !state.doctors?.some(doctor => doctor.id === schedule.doctorId)) {
      schedule.doctorId = null;
      return ask('SERVICE', 'Bạn hãy chọn bác sĩ trong danh sách hoặc cho biết tên bác sĩ muốn khám.');
    }

    if (!schedule.servicePackageId && !schedule.doctorId) {
      if (schedule.packageQuery) {
        await this.tools.searchServicePackages({
          query: schedule.packageQuery,
          branchId: schedule.branchId,
          bookingMethodCode: schedule.bookingMethodCode,
        }, state);
        const query = normalizeSearch(schedule.packageQuery);
        const exact = state.proposedPackages?.filter(pkg => normalizeSearch(pkg.name) === query
          || pkg.code.toLowerCase() === schedule.packageQuery!.trim().toLowerCase()) || [];
        // A single search hit is not necessarily the service the user selected.
        if (exact.length === 1) schedule.servicePackageId = exact[0].id;
        else return ask('SERVICE', state.proposedPackages?.length
          ? 'Bạn muốn tìm lịch cho dịch vụ nào trong các gói dưới đây?'
          : 'Chưa tìm thấy dịch vụ bạn yêu cầu. Bạn muốn tìm theo tên dịch vụ nào?');
      } else if (schedule.doctorQuery) {
        await this.tools.searchDoctors({
          query: schedule.doctorQuery,
          branchId: schedule.branchId,
          bookingMethodCode: schedule.bookingMethodCode === 'ONLINE_CONSULTATION' ? 'ONLINE_CONSULTATION' : 'CONSULTATION',
        }, state);
        const query = normalizeSearch(schedule.doctorQuery);
        const exact = state.doctors?.filter(doctor => normalizeSearch(doctor.fullName) === query) || [];
        if (exact.length === 1) schedule.doctorId = exact[0].id;
        else return ask('SERVICE', state.doctors?.length
          ? 'Bạn muốn tìm lịch cho bác sĩ nào trong danh sách dưới đây?'
          : 'Chưa tìm thấy bác sĩ bạn yêu cầu. Bạn cho biết tên bác sĩ muốn khám nhé.');
      } else {
        return ask('SERVICE', 'Bạn muốn tìm lịch cho dịch vụ hoặc bác sĩ nào?');
      }
    }
    if (schedule.servicePackageId) schedule.packageQuery = null;
    if (schedule.doctorId) schedule.doctorQuery = null;
    if (!schedule.branchId) return ask('BRANCH', 'Bạn muốn khám tại cơ sở nào? '
      + catalog.branches.map(branch => branch.name).join(', ') + '.');
    const packageMethod = schedule.servicePackageId
      ? state.proposedPackages?.find(pkg => pkg.id === schedule.servicePackageId)?.bookingMethodCode : undefined;
    if (packageMethod === 'HEALTH_PACKAGE') return ask('SERVICE', 'Gói khám sức khỏe này cần tiếp tục trên trang đặt lịch. Bạn bấm “Đặt lịch” trên thẻ gói để chọn thời gian nhé.');
    const doctorMethod = schedule.bookingMethodCode === 'CONSULTATION' || schedule.bookingMethodCode === 'ONLINE_CONSULTATION';
    if (!schedule.bookingMethodCode || (schedule.servicePackageId && doctorMethod) || (schedule.doctorId && !doctorMethod)) {
      schedule.bookingMethodCode = null;
      return ask('METHOD', schedule.doctorId
        ? 'Bạn muốn khám trực tiếp theo bác sĩ hay khám trực tuyến?'
        : 'Bạn muốn khám chuyên khoa trong giờ hay khám ngoài giờ?');
    }
    if (!schedule.date && !schedule.earliestDate) return ask('DATE', 'Bạn muốn khám ngày nào, hay tìm ngày còn lịch sớm nhất?');

    try {
      await this.tools.searchAvailableSlots(schedule, state);
      if (state.proposal) return 'Mình đã tìm thấy lịch khám dưới đây. Lịch chưa được giữ chỗ; bạn kiểm tra thông tin và xác nhận trên thẻ nếu phù hợp.';
      return ask('DATE', 'Không có lịch phù hợp với yêu cầu đã chọn. Bạn muốn đổi ngày hoặc buổi khám nào?');
    } catch (error) {
      if (!(error instanceof BadRequestException) && !(error instanceof NotFoundException)) throw error;
      const details = error.getResponse();
      if (details && typeof details === 'object' && 'code' in details && details.code === 'BOOKING_DATE_OUT_OF_RANGE') {
        // Keep the rejected date until the user explicitly chooses another one.
        return ask('DATE', error.message + ' Bạn muốn chọn ngày khác hay tìm ngày còn lịch sớm nhất?');
      }
      return ask('SERVICE', error.message);
    }
  }

  private async respond(
    params: Omit<ResponseCreateParamsNonStreaming, 'model' | 'store'>,
    signal: AbortSignal,
    model = this.intakeModel,
  ) {
    const startedAt = Date.now();
    // Explicit effort keeps Luna from falling back to medium on intake.
    const reasoning = /^gpt-6-luna(?:-\d{4}-\d{2}-\d{2})?$/.test(model)
      ? { effort: 'none' as const } : undefined;
    const request = { ...params, ...(reasoning ? { reasoning } : {}), model, store: false };
    const result = await this.client!.responses.create(request, { signal });
    const normalized = await Promise.resolve(result as OpenAIResponse).catch(error => {
      this.logger.warn({
        message: 'OpenAI request failed',
        stage: 'intake',
        model,
        name: error?.name,
        status: error?.status,
        code: error?.code,
        requestId: error?.request_id,
        causeCode: error?.cause?.code || error?.cause?.cause?.code,
      });
      throw new ServiceUnavailableException('Trợ lý AI đang gián đoạn. Vui lòng thử lại hoặc liên hệ cơ sở y tế.');
    });
    if (normalized.status !== 'completed') {
      this.logger.warn({
        event: 'ai_model_incomplete', stage: 'intake', model,
        status: normalized.status, reason: normalized.incomplete_details?.reason,
        maxOutputTokens: params.max_output_tokens, outputTokens: normalized.usage?.output_tokens,
        reasoningTokens: normalized.usage?.output_tokens_details?.reasoning_tokens
      });
      throw new ServiceUnavailableException('Phản hồi AI chưa hoàn tất. Vui lòng thử lại.');
    }
    this.logger.debug({
      event: 'ai_model_completed', stage: 'intake',
      model, durationMs: Date.now() - startedAt, maxOutputTokens: params.max_output_tokens,
      reasoningEffort: reasoning?.effort,
      inputTokens: normalized.usage?.input_tokens, outputTokens: normalized.usage?.output_tokens,
      cachedInputTokens: normalized.usage?.input_tokens_details?.cached_tokens,
      reasoningTokens: normalized.usage?.output_tokens_details?.reasoning_tokens,
    });
    return normalized;
  }

  private compactIntakeCatalog(catalog: ClinicCatalog) {
    return {
      branches: catalog.branches.map(({ code, name }) => ({ code, name })),
      specialties: catalog.specialties.map(({ name }) => name),
      bookingMethods: catalog.bookingMethods.map(({ code, name }) => ({ code, name })),
    };
  }

  private compactPackages(packages: AiChatState['proposedPackages']) {
    return packages?.slice(0, 4).map(({ id, code, name, price, branchId, bookingMethodCode }) =>
      ({ id, code, name, price, branchId, bookingMethodCode }));
  }

  private compactDoctors(doctors: AiChatState['doctors']) {
    return doctors?.slice(0, 4).map(({ id, fullName, specialtyName, branchId, bookingMethodCode }) =>
      ({ id, fullName, specialtyName, branchId, bookingMethodCode }));
  }

  private recordIntakeDuration(durationMs: number) {
    this.intakeDurations.push(durationMs);
    if (this.intakeDurations.length > 100) this.intakeDurations.shift();
    const sorted = [...this.intakeDurations].sort((a, b) => a - b);
    const percentile = (ratio: number) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
    this.logger.debug({
      event: 'ai_intake_latency',
      samples: sorted.length,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
    });
  }

  private async conversation(id?: string, userId?: string) {
    if (!id) return this.prisma.conversation.create({
      data: { userId, conversationType: 'BOOKING_ASSISTANCE' }, select: { id: true, userId: true, isClosed: true, updatedAt: true },
    });
    let row = await this.prisma.conversation.findUnique({ where: { id }, select: { id: true, userId: true, isClosed: true, updatedAt: true } });
    if (!row) throw new NotFoundException('Không tìm thấy cuộc trò chuyện. Vui lòng mở phiên mới.');
    if (!row.userId && userId) {
      await this.prisma.conversation.updateMany({ where: { id, userId: null }, data: { userId } });
      row = await this.prisma.conversation.findUniqueOrThrow({ where: { id }, select: { id: true, userId: true, isClosed: true, updatedAt: true } });
    }
    if (row.userId !== (userId || null)) throw new ForbiddenException('Bạn không có quyền truy cập cuộc trò chuyện này.');
    return row;
  }

  private saveTurn(conversationId: string, message: string, response: AiAgentChatResponse, userId?: string, version?: Date, scheduleState?: ScheduleState) {
    return this.prisma.$transaction(async tx => {
      const userAt = new Date(Math.max(Date.now(), (version?.getTime() || 0) + 1));
      const assistantAt = new Date(userAt.getTime() + 1);
      const changed = await tx.conversation.updateMany({
        where: { id: conversationId, userId: userId || null, isClosed: false, ...(version ? { updatedAt: version } : {}) },
        data: { title: message.slice(0, 100), updatedAt: assistantAt },
      });
      if (!changed.count) throw new ConflictException('Cuộc trò chuyện đã thay đổi. Vui lòng gửi lại tin nhắn.');
      await tx.message.createMany({
        data: [
          { conversationId, sender: 'USER', content: message, createdAt: userAt },
          { conversationId, sender: 'ASSISTANT', content: response.message, structuredResponse: json({ ...response, ...(scheduleState ? { scheduleState } : {}) }), createdAt: assistantAt },
        ]
      });
    });
  }

  private async rateLimit(identity: string) {
    const client = this.redis.getClient();
    if (!client) return;
    const key = 'ai:rate:' + createHash('sha256').update(identity).digest('hex');
    const count = await client.incr(key);
    if (count === 1) await client.expire(key, 60);
    if (count > 20) throw new HttpException('Bạn gửi tin nhắn quá nhanh. Vui lòng thử lại sau.', 429);
  }
}
