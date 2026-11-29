// Operator kill switch for a hostile (typically dynamically registered) OAuth client.
//
//   bun apps/mcp/scripts/disable-client.ts <client_id>          (from a source checkout)
//   bun dist/disable-client.js <client_id>                       (production image)
//   docker compose -f docker-compose.prod.yml exec mcp bun dist/disable-client.js <client_id>
//
// `bun run build` and the Dockerfile bundle this file next to dist/index.js. Run it inside
// the mcp container (it needs the same environment as the service). Sets
// `oauth_clients.disabled_at`, revokes every token of every user for that client and
// every stored consent. Access tokens stop working on their next request (verify
// checks the client row); authorize and refresh refuse a disabled client.

import { disableClient, isUuid } from '@ai-agents-observability/oauth';
import { configureQueries, getPrisma } from '@ai-agents-observability/queries/db';

import { loadConfig } from '../src/config';

const clientId = process.argv[2];
if (!clientId || !isUuid(clientId)) {
  console.error('usage: bun dist/disable-client.js <client_id (uuid)>');
  process.exit(2);
}

const config = loadConfig();
configureQueries({
  client: { max: 1, statementTimeoutMs: config.mcp_db_statement_timeout_ms },
  databaseUrl: config.database_url,
});
const done = await disableClient(getPrisma(), clientId);
console.log(done ? `disabled client ${clientId}` : `no such client ${clientId}`);
process.exit(done ? 0 : 1);
