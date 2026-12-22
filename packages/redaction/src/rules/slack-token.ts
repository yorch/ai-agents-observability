import { makeRule } from './types';

// xoxa- (legacy), xoxb- (bot), xoxp- (user), xoxe- (refresh), xapp- (app) — require at least 10 chars after prefix
// An incoming webhook URL is a credential too: whoever has it can post.
const RE =
  /(?:xox[abep]|xapp)-[0-9A-Za-z-]{10,}|https:\/\/hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/[\w/-]{10,}/g;

export const slackTokenRule = makeRule('slack-token', RE);
