import { getPackageDeployments } from './helpers/package-deployment.helper.js';
import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma/prisma.service.js';
import { getStaffUser } from '../../common/utils/staff.utils.js';
import { CLINIC_SESSION_WINDOWS } from '../../common/constants/clinic-sessions.js';
import { PACKAGE_RECEPTION_SELECT, packageAcceptsSlot } from './helpers/package-reception.helper.js';
import { CreatePackageReceptionSlotsDto, UpdatePackageReceptionSlotDto } from './dtos/package-reception-slot.dto.js';

@Injectable()
export class PackageReceptionSlotsService {
  constructor(private readonly prisma: PrismaService) {}

  private async resolveScope(userId: string, requestedBranchId?: number) {
    const actor = await getStaffUser(this.prisma, userId);
    if (actor.role === 'BRANCH_MANAGER') {
      if (!actor.branchId) throw new ForbiddenException('Chỉ quản lý chi nhánh được cấu hình khung tiếp nhận');
      return { isChain: false, branchId: actor.branchId };
    }
    if (actor.role === 'CHAIN_MANAGER') {
      return { isChain: true, branchId: requestedBranchId };
    }
    throw new ForbiddenException('Chỉ quản lý chi nhánh hoặc quản lý chuỗi được cấu hình khung tiếp nhận');
  }

  async list(userId: string, packageId?: number, requestedBranchId?: number) {
    const scope = await this.resolveScope(userId, requestedBranchId);
    if (packageId !== undefined && (!Number.isInteger(packageId) || packageId < 1)) throw new BadRequestException('Mã gói khám không hợp lệ');
    const from = new Date(new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10));
    const rows = await this.prisma.packageReceptionSlot.findMany({
      where: {
        receptionSchedule: {
          ...(scope.branchId ? { branchId: scope.branchId } : {}),
          ...(packageId ? { servicePackageId: packageId } : {}),
        },
        date: { gte: from },
      },
      select: {
        id: true,
        receptionScheduleId: true,
        date: true,
        startTime: true,
        endTime: true,
        capacity: true,
        occupiedCount: true,
        isActive: true,
        receptionSchedule: {
          select: {
            branchId: true,
            branch: { select: { id: true, name: true } },
            servicePackageId: true,
            servicePackage: { select: { name: true } },
          },
        },
      },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
      take: 1000,
    });
    return rows.map(({ receptionSchedule, ...slot }) => ({
      ...slot,
      branchId: receptionSchedule.branchId,
      branchName: receptionSchedule.branch?.name,
      servicePackageId: receptionSchedule.servicePackageId,
      servicePackage: receptionSchedule.servicePackage,
    }));
  }

  async create(userId: string, input: CreatePackageReceptionSlotsDto) {
    const scope = await this.resolveScope(userId, input.branchId);
    const from = new Date(`${input.from}T00:00:00.000Z`);
    const to = new Date(`${input.to}T00:00:00.000Z`);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new BadRequestException('Định dạng ngày không hợp lệ');
    }
    const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    const slotDurationMin = input.slotDurationMin || 30;
    const hasCustomWindow = Boolean(input.startTime && input.endTime);
    const start = hasCustomWindow ? minutes(input.startTime!) : 0;
    const end = hasCustomWindow ? minutes(input.endTime!) : 0;
    if (to < from || (hasCustomWindow && (end <= start || (end - start) % slotDurationMin !== 0))) {
      throw new BadRequestException('Khoảng ngày hoặc khung giờ không hợp lệ; thời lượng phải chia hết khoảng giờ tiếp nhận');
    }
    return this.prisma.$transaction(async tx => {
      const pkg = await tx.servicePackage.findUnique({ where: { id: input.servicePackageId }, select: PACKAGE_RECEPTION_SELECT });
      const deployedBranchIds = pkg?.isActive
        ? getPackageDeployments(pkg)
            .filter(method => method.isEnabled && method.bookingMethod.code === 'HEALTH_PACKAGE')
            .map(method => method.branchId)
        : [];
      const targetBranchIds = scope.branchId
        ? (deployedBranchIds.includes(scope.branchId) ? [scope.branchId] : [])
        : deployedBranchIds;
      if (!targetBranchIds.length) {
        throw new BadRequestException('Gói khám chưa được triển khai theo hình thức gói tổng quát tại chi nhánh');
      }

      const data: Prisma.PackageReceptionSlotCreateManyInput[] = [];
      const timeValue = (value: number) => new Date(Date.UTC(1970, 0, 1, Math.floor(value / 60), value % 60));

      for (const branchId of targetBranchIds) {
        await tx.$queryRaw`SELECT id FROM branches WHERE id = ${branchId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM package_reception_schedules WHERE branch_id = ${branchId} AND service_package_id = ${input.servicePackageId} ORDER BY id FOR SHARE`;
        for (let day = from.getTime(); day <= to.getTime(); day += 86400000) {
          const date = new Date(day);
          const source = pkg!.receptionSchedules.find(schedule => schedule.branchId === branchId && schedule.dayOfWeek === date.getUTCDay());
          if (!source) continue;
          const windows = hasCustomWindow
            ? [{ start, end }]
            : (source.sessions || [])
                .map(code => CLINIC_SESSION_WINDOWS[code as keyof typeof CLINIC_SESSION_WINDOWS])
                .filter(Boolean)
                .map(w => ({ start: minutes(w.start), end: minutes(w.end) }));

          for (const win of windows) {
            for (let cursor = win.start; cursor < win.end; cursor += slotDurationMin) {
              const startTime = timeValue(cursor), endTime = timeValue(cursor + slotDurationMin);
              if (!packageAcceptsSlot(pkg!.receptionSchedules, branchId, date, startTime)) continue;
              const allowedWindow = Object.values(CLINIC_SESSION_WINDOWS).find(window => startTime.toISOString().slice(11, 16) >= window.start && startTime.toISOString().slice(11, 16) < window.end);
              if (!allowedWindow || endTime.toISOString().slice(11, 16) > allowedWindow.end) continue;
              data.push({ receptionScheduleId: source.id, date, startTime, endTime, capacity: input.capacity });
            }
          }
        }
      }
      if (!data.length) throw new BadRequestException('Không có khung nào nằm trong ngày và buổi tiếp nhận đã cấu hình của gói');
      const existing = await tx.packageReceptionSlot.findMany({
        where: {
          receptionSchedule: { branchId: { in: targetBranchIds }, servicePackageId: input.servicePackageId },
          date: { gte: from, lte: to },
        },
        select: { receptionScheduleId: true, date: true, startTime: true, endTime: true },
      });
      if (data.some(item => existing.some(old => old.receptionScheduleId === item.receptionScheduleId && old.date.getTime() === (item.date as Date).getTime() && old.startTime < item.endTime && old.endTime > item.startTime && (old.startTime.getTime() !== (item.startTime as Date).getTime() || old.endTime.getTime() !== (item.endTime as Date).getTime())))) throw new ConflictException('Khung mới chồng lấn với khung tiếp nhận hiện có');
      return tx.packageReceptionSlot.createMany({ data, skipDuplicates: true });
    });
  }

  async update(userId: string, id: number, input: UpdatePackageReceptionSlotDto) {
    const scope = await this.resolveScope(userId);
    const result = await this.prisma.packageReceptionSlot.updateMany({
      where: {
        id,
        ...(scope.branchId ? { receptionSchedule: { branchId: scope.branchId } } : {}),
        ...(input.capacity !== undefined ? { occupiedCount: { lte: input.capacity } } : {}),
      },
      data: input,
    });
    if (result.count !== 1) throw new ConflictException('Không tìm thấy khung tại chi nhánh hoặc sức chứa nhỏ hơn số chỗ đã đặt');
    return { success: true };
  }
}
