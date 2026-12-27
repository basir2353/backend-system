import { Module } from "@nestjs/common";
import { PlatformModule } from "../platform/platform.module";
import { PermissionsGuard } from "../users/permissions.guard";
import { SystemTypeGuard } from "../users/system-type.guard";
import { EmbroideryController } from "./embroidery.controller";
import { EmbroideryService } from "./embroidery.service";
import { FactoryController } from "./factory.controller";
import { FactoryOpsService } from "./factory-ops.service";
import { FactoryService } from "./factory.service";

@Module({
  imports: [PlatformModule],
  controllers: [EmbroideryController, FactoryController],
  providers: [EmbroideryService, FactoryService, FactoryOpsService, PermissionsGuard, SystemTypeGuard],
  exports: [EmbroideryService, FactoryService, FactoryOpsService],
})
export class EmbroideryModule {}
