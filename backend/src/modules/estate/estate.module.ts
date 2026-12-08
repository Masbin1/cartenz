import { Global, Module } from '@nestjs/common';
import { EstateCapacityService } from './estate-capacity.service';

/**
 * The provisioned estate as the host sees it (ADR-096 §4, §6): instance memory
 * and CPU from cgroup v2, disk, and the memory budget provisioning checks.
 *
 * Global because provisioning (ProjectsModule) and the monitor both read it,
 * and neither should depend on the other's module to get it.
 */
@Global()
@Module({
  providers: [EstateCapacityService],
  exports: [EstateCapacityService],
})
export class EstateModule {}
