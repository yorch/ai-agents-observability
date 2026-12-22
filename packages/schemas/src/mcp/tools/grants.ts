// `grants_*` tools (design 4.2). Role `requester` (ORG_ADMIN, INVESTIGATOR).

import { z } from 'zod';

import { read, write } from '../builders';
import {
  confirmFields,
  cursorInput,
  GRANT_SCOPES,
  GrantSummary,
  limitInput,
  pageOf,
  uuidOf,
  writeResult,
} from '../common';
import { idString, isoDateTime } from '../untrusted';

export const grantsListMine = read({
  access: 'requester',
  description:
    'Your own access grants and requests, with their status. A request that named a person by email or login shows no target_user_id until it is approved.',
  input: z.strictObject({ cursor: cursorInput, limit: limitInput(50) }),
  name: 'grants_list_mine',
  output: pageOf(GrantSummary),
  scopes: ['grants:request'],
  title: 'List my access grants',
});

export const grantsRequest = write({
  access: 'requester',
  auditAction: 'GRANT_REQUESTED',
  description:
    'Request time-boxed access to one session or to all sessions of one person, named by email, GitHub login or user id. The request confers nothing until a different org admin approves it.',
  idempotent: false,
  input: z
    .strictObject({
      ...confirmFields,
      justification: z
        .string()
        .trim()
        .min(3)
        .max(1000)
        .describe('Why you need access. The approving admin reads it.'),
      scope: z.enum(GRANT_SCOPES).describe('One session, or all sessions of one user.'),
      target_session_id: uuidOf('With SINGLE_SESSION: the session').optional(),
      target_user: z
        .string()
        .trim()
        .min(1)
        .max(320)
        .optional()
        .describe(
          'With USER_SESSIONS: the email address or GitHub login of the person. The answer never says whether an account matches, so check the spelling with the user.',
        ),
      target_user_id: uuidOf(
        'With USER_SESSIONS, instead of target_user: the user id, if you have it',
      ).optional(),
    })
    .refine(
      (v) => {
        const users = [v.target_user, v.target_user_id].filter((t) => t !== undefined).length;
        return v.scope === 'SINGLE_SESSION'
          ? v.target_session_id !== undefined && users === 0
          : v.target_session_id === undefined && users === 1;
      },
      {
        message:
          'SINGLE_SESSION needs target_session_id only; USER_SESSIONS needs target_user (email or login) or target_user_id, not both',
      },
    ),
  name: 'grants_request',
  output: writeResult(z.object({ grant_id: idString(), requested_at: isoDateTime() })),
  scopes: ['grants:request'],
  tier: 1,
  title: 'Request an access grant',
});

export const GRANTS_TOOLS = [grantsListMine, grantsRequest] as const;
