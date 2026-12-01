import { randomUUID } from 'crypto';
import { extname, join } from 'path';
import { rm } from 'fs/promises';
import {
  BadRequestException, Controller, Delete, Get, HttpCode, Param, Post,
  UnsupportedMediaTypeException, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { Doc, IngestService, STORAGE } from './ingest.service.js';
import { RagDataService } from './rag-data.service.js';

// Decide the type from the extension: clients (curl, browsers) often send application/octet-stream.
const TYPES: Record<string, string> = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', // formats Ollama's vision models decode
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.webm': 'audio/webm', // ffmpeg decodes all
  // shortcut: .webm is treated as audio (what browsers record); a .webm video would lose its frames.
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
};
const modalityOf = (mime: string) => ['image', 'audio', 'video'].find((m) => mime.startsWith(`${m}/`)) ?? 'text';

const upload = FileInterceptor('file', {
  storage: diskStorage({
    destination: STORAGE,
    filename: (_req, f, cb) => cb(null, randomUUID() + extname(f.originalname).toLowerCase()),
  }),
  limits: { fileSize: 500 * 1024 * 1024 }, // videos are big; local project, so a generous cap
  fileFilter: (_req, f, cb) => {
    const ext = extname(f.originalname).toLowerCase();
    if (TYPES[ext]) cb(null, true);
    else cb(new UnsupportedMediaTypeException(`unsupported file type "${ext}", allowed: ${Object.keys(TYPES).join(' ')}`), false);
  },
});

@Controller('documents')
export class DocumentsController {
  constructor(private readonly rag: RagDataService, private readonly ingest: IngestService) {}

  @Get()
  list() {
    return this.rag.call('listDocuments');
  }

  @Post()
  @HttpCode(202) // accepted: indexing continues in the background, poll GET /documents for status
  @UseInterceptors(upload)
  async upload(@UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('send the file as multipart field "file"');
    const mime = TYPES[extname(file.originalname).toLowerCase()];
    const doc = await this.rag.call<Doc>('createDocument', {
      filename: file.originalname,
      mime,
      modality: modalityOf(mime),
      storagePath: file.filename,
    });
    // shortcut: in-process background job; if the BFF dies mid-ingest the doc stays "pending" forever. Use a job queue if that matters.
    void this.ingest.ingest(doc);
    return doc;
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    const doc = await this.rag.call<Doc>('deleteDocument', { id });
    await rm(join(STORAGE, doc.storagePath), { force: true });
    await rm(join(STORAGE, 'frames', doc.id), { recursive: true, force: true }); // a video's saved keyframes
    return doc;
  }
}
