import { join } from 'path';
import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ClientGrpc, ClientProviderOptions, Transport } from '@nestjs/microservices';
import { firstValueFrom, Observable } from 'rxjs';

// Same proto + loader options as services/data/src/main.ts, so both sides agree on field names (camelCase).
export const RAG_DATA_CLIENT: ClientProviderOptions = {
  name: 'RAG_DATA',
  transport: Transport.GRPC,
  options: {
    package: 'rag',
    protoPath: join(import.meta.dirname, '../../../proto/rag.proto'),
    url: 'localhost:50051',
    loader: { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true },
  },
};

// Thin wrapper over the generated gRPC stub: rag.call('listDocuments') -> Promise instead of Observable.
@Injectable()
export class RagDataService implements OnModuleInit {
  private stub: Record<string, (req: object) => Observable<any>>;

  constructor(@Inject('RAG_DATA') private readonly client: ClientGrpc) {}

  onModuleInit() {
    this.stub = this.client.getService('RagData');
  }

  call<T = any>(method: string, req: object = {}): Promise<T> {
    return firstValueFrom(this.stub[method](req));
  }
}
