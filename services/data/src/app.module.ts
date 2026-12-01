import { Module } from '@nestjs/common';
import { PrismaService } from './prisma.service.js';
import { RagController } from './rag.controller.js';

@Module({ controllers: [RagController], providers: [PrismaService] })
export class AppModule {}
