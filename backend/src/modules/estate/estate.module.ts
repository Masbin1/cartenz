import { Global, Module } from '@nestjs/common';
import { EstateCapacityService } from './estate-capacity.service';
import { EstateMonitorService } from './estate-monitor.service';
import { EstateController } from './estate.controller';

/**
 * The provisioned estate as the host sees it (ADR-096 §4, §6): instance memory
 * and CPU from cgroup v2, disk, the memory budget provisioning checks, the
 * minute monitor (run by cartenz-worker) and the administrators' estate route.
 *
 * Global because provisioning (ProjectsModule) and the worker both read it,
 * and neither should depend on the other's module to get it.
 */
@Global()
@Module({
  controllers: [EstateController],
  providers: [EstateCapacityService, EstateMonitorService],
  exports: [EstateCapacityService, EstateMonitorService],
})
export class EstateModule {}
