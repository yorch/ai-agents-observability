import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type OAuthClientProvider,
  UnauthorizedError,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { expect } from '@playwright/test';

const MCP_URL = `${process.env.E2E_MCP_URL}/mcp`;
const STATE = 'e2e-state';

type Answer = { content: { text?: string; type: string }[]; isError?: boolean } & {
  structuredContent?: Record<string, unknown>;
};

/**
 * What an agent does to connect, with the official MCP SDK: discovery, registration, PKCE and the
 * code exchange are the SDK's own. Only the browser is left to the test: open `authorizeUrl` there,
 * decide, and `callback` is what the browser brought back to the agent's own loopback address.
 */
export async function connectAgent(scope: string) {
  let received: (params: URLSearchParams) => void = () => {};
  const callback = new Promise<URLSearchParams>((resolve) => {
    received = resolve;
  });
  const loopback = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Back at the agent</h1>');
    received(url.searchParams);
  });
  await new Promise<void>((resolve) => loopback.listen(0, '127.0.0.1', resolve));
  const redirectUrl = `http://127.0.0.1:${(loopback.address() as AddressInfo).port}/callback`;

  let authorizeUrl: URL | undefined;
  let client: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier = '';
  const authProvider: OAuthClientProvider = {
    clientInformation: () => client,
    clientMetadata: {
      client_name: 'E2E agent',
      grant_types: ['authorization_code', 'refresh_token'],
      redirect_uris: [redirectUrl],
      response_types: ['code'],
      scope,
      token_endpoint_auth_method: 'none',
    },
    codeVerifier: () => verifier,
    redirectToAuthorization: (url) => {
      authorizeUrl = url;
    },
    redirectUrl,
    saveClientInformation: (info) => {
      client = info;
    },
    saveCodeVerifier: (value) => {
      verifier = value;
    },
    saveTokens: (value) => {
      tokens = value;
    },
    state: () => STATE,
    tokens: () => tokens,
  };
  const connection = () => {
    const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), { authProvider });
    return { mcp: new Client({ name: 'e2e', version: '1' }), transport };
  };

  const first = connection();
  // The transport type and `exactOptionalPropertyTypes` disagree about `sessionId`.
  const refused = first.mcp.connect(first.transport as Parameters<Client['connect']>[0]);
  await expect(refused).rejects.toThrow(UnauthorizedError);
  if (!authorizeUrl) {
    throw new Error('The server did not send the client to an authorization page.');
  }

  let open: Client | undefined;
  return {
    authorizeUrl: authorizeUrl.href,
    async call(name: string, args: Record<string, unknown>): Promise<Answer> {
      return (await open?.callTool({ arguments: args, name })) as Answer;
    },
    async callback(): Promise<URLSearchParams> {
      const params = await callback;
      expect(params.get('state')).toBe(STATE);
      return params;
    },
    async close(): Promise<void> {
      await open?.close();
      loopback.closeAllConnections();
      loopback.close();
    },
    grantedScope: () => tokens?.scope,
    /** Exchanges the code for a token and opens an authenticated connection. */
    async signIn(code: string): Promise<Client> {
      await first.transport.finishAuth(code);
      const { mcp, transport } = connection();
      await mcp.connect(transport as Parameters<Client['connect']>[0]);
      open = mcp;
      return mcp;
    },
  };
}
