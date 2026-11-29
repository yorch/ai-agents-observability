// MCP contracts (docs/mcp/DESIGN.md): scopes, tool metadata, the untrusted-content marker,
// zod I/O schemas for every tool, and the capability manifest. Pure: no runtime imports.

export * from './capability-manifest';
export * from './common';
export * from './scopes';
export * from './tool-def';
export * from './tools/admin';
export * from './tools/grants';
export * from './tools/index';
export * from './tools/me';
export * from './tools/org';
export * from './tools/team';
export * from './untrusted';
