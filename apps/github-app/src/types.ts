import type { PrismaClient } from '@ai-agents-observability/db';

export type AppEnv = {
  Variables: {
    requestId: string;
  };
};

export type AppDb = Pick<
  PrismaClient,
  | '$queryRaw'
  | '$transaction'
  | 'jiraIssue'
  | 'pRCheckRun'
  | 'pRReview'
  | 'pullRequest'
  | 'pRRollup'
  | 'repo'
  | 'session'
  | 'sessionCommitLink'
  | 'sessionPRLink'
  | 'user'
  | 'webhookDelivery'
>;
