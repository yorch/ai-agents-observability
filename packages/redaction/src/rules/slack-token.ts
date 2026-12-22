import { makeRule } from './types';

// xoxa- (legacy), xoxb- (bot), xoxp- (user), xoxe- (refresh), xapp- (app) — require at least 10 chars after prefix
const RE = /(?:xox[abep]|xapp)-[0-9A-Za-z-]{10,}/g;

export const slackTokenRule = makeRule('slack-token', RE);
