import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';

export class CreatePackageReceptionSlotsDto {
  @Type(() => Number) @IsInt() @Min(1) servicePackageId: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) branchId?: number;
  @Matches(/^\d{4}-\d{2}-\d{2}$/) from: string;
  @Matches(/^\d{4}-\d{2}-\d{2}$/) to: string;
  @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) startTime?: string;
  @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) endTime?: string;
  @IsOptional() @IsInt() @Min(10) @Max(120) slotDurationMin?: number;
  @IsInt() @Min(1) @Max(200) capacity: number;
}
export class UpdatePackageReceptionSlotDto {
  @IsOptional() @IsInt() @Min(1) @Max(200) capacity?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}
