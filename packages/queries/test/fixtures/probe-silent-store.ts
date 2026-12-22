// Run with bun by ../probe-bucket.test.ts: a store that accepts the connection and never answers.
import { createServer } from 'node:net';
import { getS3Client, probeBucket } from '../../src/s3';

const server = createServer(() => {}).listen(0, '127.0.0.1', async () => {
  const { port } = server.address() as { port: number };
  const s3 = getS3Client({
    s3AccessKeyId: 'a',
    s3Bucket: 'b',
    s3Endpoint: `http://127.0.0.1:${port}`,
    s3Region: 'us-east-1',
    s3SecretAccessKey: 's',
  });
  const outcome = await probeBucket(s3, 'b', 300).then(
    () => 'answered',
    (err: Error) => `rejected: ${(err.cause as Error | undefined)?.message ?? err.message}`,
  );
  process.stdout.write(outcome);
  process.exit(0);
});
