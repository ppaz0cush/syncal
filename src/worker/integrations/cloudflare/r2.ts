import type { Analytics, Row } from './analytics';
import type { MetricId } from './limits';
import { mapPart, type Part } from './parts';
import { total, unlisted, type Reading } from './readings';

const GB = 1e9;
const DAYS_PER_BILLED_MONTH = 30;

/** https://developers.cloudflare.com/r2/pricing/ Everything in neither list counts as Class A, also what is new. */
const FREE = ['DeleteObject', 'DeleteBucket', 'AbortMultipartUpload'];
const CLASS_B = [
  'HeadBucket',
  'HeadObject',
  'GetObject',
  'UsageSummary',
  'GetBucketEncryption',
  'GetBucketLocation',
  'GetBucketCors',
  'GetBucketLifecycleConfiguration',
];

type R2MetricId = Extract<MetricId, `r2.${string}`>;

function classOf(action: string): 'free' | 'a' | 'b' {
  if (FREE.includes(action)) return 'free';
  return CLASS_B.includes(action) ? 'b' : 'a';
}

const isInfrequent = (row: Row<'r2Storage'> | Row<'r2Operations'>) =>
  row.dimensions.storageClass === 'InfrequentAccess';

/** Some operations, such as listing the buckets, belong to none of them. */
const bucket = (name: string, used: number) => unlisted('r2', name, used, 'No bucket');

/** Null when there is nothing to show: most accounts never use Infrequent Access. */
const ifUsed = (part: Part<Reading>) => (part.ok && part.data.used > 0 ? part : null);

export function readR2(
  analytics: Pick<Analytics, 'r2Storage' | 'r2Operations'>,
): Record<R2MetricId, Part<Reading> | null> {
  const storage = (infrequent: boolean) =>
    mapPart(analytics.r2Storage, (rows) =>
      total(
        rows
          .filter((row) => isInfrequent(row) === infrequent)
          .map(({ dimensions, max }) =>
            bucket(dimensions.bucketName, (max.payloadSize + max.metadataSize) / GB / DAYS_PER_BILLED_MONTH),
          ),
      ),
    );
  const operations = (operationClass: 'a' | 'b', infrequent: boolean) =>
    mapPart(analytics.r2Operations, (rows) =>
      total(
        rows
          .filter((row) => isInfrequent(row) === infrequent && classOf(row.dimensions.actionType) === operationClass)
          .map(({ dimensions, sum }) => bucket(dimensions.bucketName, sum.requests)),
      ),
    );
  return {
    'r2.storage': storage(false),
    'r2.class-a': operations('a', false),
    'r2.class-b': operations('b', false),
    'r2.infrequent-storage': ifUsed(storage(true)),
    'r2.infrequent-class-a': ifUsed(operations('a', true)),
    'r2.infrequent-class-b': ifUsed(operations('b', true)),
  };
}
