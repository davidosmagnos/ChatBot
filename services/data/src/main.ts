import 'reflect-metadata';
import { join } from 'path';
import { NestFactory } from '@nestjs/core';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import { AppModule } from './app.module.js';

async function bootstrap() {
  const app = await NestFactory.createMicroservice<MicroserviceOptions>(AppModule, {
    transport: Transport.GRPC,
    options: {
      package: 'rag',
      protoPath: join(import.meta.dirname, '../../../proto/rag.proto'),
      url: '0.0.0.0:50051',
      // keepCase:false turns proto snake_case into JS camelCase, matching Prisma's field names
      loader: { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true },
    },
  });
  await app.listen();
  console.log('data-service gRPC listening on :50051');
}
bootstrap();
