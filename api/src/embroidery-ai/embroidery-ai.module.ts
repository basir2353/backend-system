import { Module } from "@nestjs/common";
import { EmbroideryModule } from "../embroidery/embroidery.module";
import { PlatformModule } from "../platform/platform.module";
import { PermissionsGuard } from "../users/permissions.guard";
import { SystemTypeGuard } from "../users/system-type.guard";
import { EmbroideryAiController } from "./embroidery-ai.controller";
import { EmbroideryAiService } from "./embroidery-ai.service";
import { EmbroideryAiToolsService } from "./embroidery-ai-tools.service";

@Module({
  imports: [EmbroideryModule, PlatformModule],
  controllers: [EmbroideryAiController],
  providers: [EmbroideryAiService, EmbroideryAiToolsService, PermissionsGuard, SystemTypeGuard],
  exports: [EmbroideryAiService],
})
export class EmbroideryAiModule {}
