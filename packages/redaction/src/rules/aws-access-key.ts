import { makeRule } from './types';

// AKIA: long-lived key ids. ASIA: temporary ones issued by STS.
const RE = /A[KS]IA[0-9A-Z]{16}/g;

export const awsAccessKeyRule = makeRule('aws-access-key', RE);
