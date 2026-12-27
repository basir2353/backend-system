import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from "@nestjs/common";
import {
  embroideryAiChatRequestSchema,
  embroideryAiCreateConversationSchema,
} from "@platform/contracts";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AccessJwtPayload } from "../auth/jwt.types";
import { PermissionsGuard } from "../users/permissions.guard";
import { RequirePermissions } from "../users/require-permission.decorator";
import { SystemTypeGuard } from "../users/system-type.guard";
import { RequireSystemType } from "../users/require-system-type.decorator";
import { EmbroideryAiService } from "./embroidery-ai.service";

@Controller("v1/embroidery-ai")
@UseGuards(JwtAuthGuard, PermissionsGuard, SystemTypeGuard)
@RequireSystemType("embroidery")
export class EmbroideryAiController {
  constructor(private readonly embroideryAi: EmbroideryAiService) {}

  @Get("status")
  @RequirePermissions("pops.ai.assistant", "pops.users.manage", "embroidery.read", "*")
  status(@CurrentUser() user: AccessJwtPayload) {
    return this.embroideryAi.getStatus(user);
  }

  @Get("insights")
  @RequirePermissions("pops.ai.assistant", "pops.users.manage", "embroidery.read", "*")
  insights(
    @CurrentUser() user: AccessJwtPayload,
    @Query("branchCode") branchCode: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    return this.embroideryAi.getInsights(user, branchCode, { from, to });
  }

  @Get("conversations")
  @RequirePermissions("pops.ai.assistant", "pops.users.manage", "*")
  listConversations(@CurrentUser() user: AccessJwtPayload) {
    return this.embroideryAi.listConversations(user);
  }

  @Get("conversations/:id")
  @RequirePermissions("pops.ai.assistant", "pops.users.manage", "*")
  getConversation(@CurrentUser() user: AccessJwtPayload, @Param("id") id: string) {
    return this.embroideryAi.getConversation(user, id);
  }

  @Post("conversations")
  @RequirePermissions("pops.ai.assistant", "pops.users.manage", "*")
  createConversation(@CurrentUser() user: AccessJwtPayload, @Body() body: unknown) {
    return this.embroideryAi.createConversation(user, embroideryAiCreateConversationSchema.parse(body));
  }

  @Delete("conversations/:id")
  @RequirePermissions("pops.ai.assistant", "pops.users.manage", "*")
  deleteConversation(@CurrentUser() user: AccessJwtPayload, @Param("id") id: string) {
    return this.embroideryAi.deleteConversation(user, id);
  }

  @Post("chat")
  @RequirePermissions("pops.ai.assistant", "pops.users.manage", "*")
  chat(@CurrentUser() user: AccessJwtPayload, @Body() body: unknown) {
    return this.embroideryAi.chat(user, embroideryAiChatRequestSchema.parse(body));
  }
}
