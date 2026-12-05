import fs from 'node:fs';
import path from 'node:path';
import { S3Client, PutObjectCommand, GetObjectCommand, CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
import { sha256 } from './crypto';

const OBJECT_STORE_DRIVER = process.env.OBJECT_STORE_DRIVER || 'local';
const S3_BUCKET = process.env.S3_BUCKET || 'parikshahub';
const LOCAL_S3_DIR = process.env.LOCAL_S3_DIR || path.resolve(process.cwd(), 'data', 's3');

let s3Client: S3Client | null = null;
let bucketEnsured = false;

async function getS3(): Promise<S3Client> {
  if (!s3Client) {
    s3Client = new S3Client({
      endpoint: process.env.S3_ENDPOINT || 'http://127.0.0.1:9000',
      region: process.env.S3_REGION || 'ap-south-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY || 'minioadmin',
        secretAccessKey: process.env.S3_SECRET_KEY || 'minioadmin',
      },
    });
  }
  if (!bucketEnsured) {
    try {
      await s3Client.send(new HeadBucketCommand({ Bucket: S3_BUCKET }));
    } catch {
      try {
        await s3Client.send(new CreateBucketCommand({ Bucket: S3_BUCKET }));
      } catch {
        // Race condition if another service created it simultaneously
      }
    }
    bucketEnsured = true;
  }
  return s3Client;
}

export async function putObject(
  key: string,
  body: Buffer | string,
  contentType = 'application/octet-stream'
): Promise<{ key: string; sha256: string; sizeBytes: number }> {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const hash = sha256(buf);

  if (OBJECT_STORE_DRIVER === 's3') {
    const client = await getS3();
    await client.send(
      new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: key,
        Body: buf,
        ContentType: contentType,
      })
    );
    return { key, sha256: hash, sizeBytes: buf.length };
  }

  const fullPath = path.join(LOCAL_S3_DIR, key);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, buf);
  return { key, sha256: hash, sizeBytes: buf.length };
}

export async function getObject(key: string): Promise<Buffer | null> {
  if (OBJECT_STORE_DRIVER === 's3') {
    try {
      const client = await getS3();
      const res = await client.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
      if (!res.Body) return null;
      const chunks: Buffer[] = [];
      for await (const chunk of res.Body as AsyncIterable<Buffer>) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    } catch {
      return null;
    }
  }

  const fullPath = path.join(LOCAL_S3_DIR, key);
  if (!fs.existsSync(fullPath)) return null;
  return fs.readFileSync(fullPath);
}
