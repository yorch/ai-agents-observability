import { Hono } from 'hono';

/**
 * Seam for the MCP server core (docs/mcp/DESIGN.md sections 4 and 7): the
 * Streamable HTTP transport at /mcp, session binding, token verification and
 * the tool pipeline.
 *
 * Owned by M19. It is an empty router until then, mounted by app.ts, so the
 * server-core work edits only files under src/server/ and src/tools/ and does
 * not touch app.ts.
 */
export const mcpRoutes = new Hono();
