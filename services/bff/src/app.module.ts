import { Module } from '@nestjs/common';
import { ClientsModule } from '@nestjs/microservices';
import { ChatController } from './chat.controller.js';
import { ClipService } from './clip.service.js';
import { DebugController } from './debug.controller.js';
import { DocumentsController } from './documents.controller.js';
import { IngestService } from './ingest.service.js';
import { OllamaService } from './ollama.service.js';
import { RAG_DATA_CLIENT, RagDataService } from './rag-data.service.js';
import { VideoService } from './video.service.js';
import { WhisperService } from './whisper.service.js';

@Module({
  imports: [ClientsModule.register([RAG_DATA_CLIENT])],
  controllers: [DocumentsController, DebugController, ChatController],
  providers: [RagDataService, OllamaService, ClipService, WhisperService, VideoService, IngestService],
})
export class AppModule {}
