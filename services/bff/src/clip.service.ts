import { Injectable } from '@nestjs/common';

const CLIP = 'http://localhost:8001'; // services/embedder (docker compose up -d embedder)

// CLIP puts text and images into one shared 512-d space, separate from bge-m3's.
@Injectable()
export class ClipService {
  embedText(texts: string[]): Promise<number[][]> {
    return this.post('/embed/text', { texts });
  }

  embedImages(imagesB64: string[]): Promise<number[][]> {
    return this.post('/embed/image', { images_b64: imagesB64 });
  }

  private async post(path: string, body: object): Promise<number[][]> {
    const res = await fetch(`${CLIP}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`CLIP ${path} ${res.status}: ${await res.text()}`);
    return (await res.json()).embeddings;
  }
}
