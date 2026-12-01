import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { STORAGE } from './ingest.service.js';

const app = await NestFactory.create<NestExpressApplication>(AppModule);
// The Flutter web app is served from another origin (port), so the browser needs CORS headers to call us.
// shortcut: allows any origin, fine for a local project; restrict to the app's origin before deploying anywhere.
app.enableCors();
// Uploaded files (image thumbnails in citations) at /files/<storagePath>. express.static blocks ../ traversal.
app.useStaticAssets(STORAGE, { prefix: '/files/' });
await app.listen(3000);
console.log('BFF listening on http://localhost:3000');
