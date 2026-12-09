import { ArrayMaxSize, ArrayUnique, IsArray, IsUUID } from 'class-validator';

export class RemoveBranchManagerDto {
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  expectedManagerIds!: string[];
}

export class AssignBranchManagerDto extends RemoveBranchManagerDto {
  @IsUUID()
  managerId!: string;
}
