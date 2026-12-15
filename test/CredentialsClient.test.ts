import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@aws-sdk/credential-provider-node', () => ({
  defaultProvider: vi.fn(() => async () => ({ accessKeyId: 'AKIA', secretAccessKey: 'secret' })),
}));

import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { CredentialsClient } from '../src/CredentialsClient';

describe('CredentialsClient', {}, () => {
  it('pins ambient credential resolution to the configured region and STS endpoint', {}, async () => {
    const client = new CredentialsClient({
      region: 'eu-west-1',
      stsEndpoint: 'https://sts.example.com',
      roleChaining: false,
    });
    // biome-ignore lint/suspicious/noExplicitAny: any required to call private method
    await (client as any).loadCredentials();
    expect(defaultProvider).toHaveBeenCalledWith({
      clientConfig: expect.objectContaining({ region: 'eu-west-1', endpoint: 'https://sts.example.com' }),
    });
  });

  it('omits unset client config values from ambient credential resolution', {}, async () => {
    const client = new CredentialsClient({ region: 'eu-west-1', roleChaining: false });
    // biome-ignore lint/suspicious/noExplicitAny: any required to call private method
    await (client as any).loadCredentials();
    expect(defaultProvider).toHaveBeenLastCalledWith({
      clientConfig: { region: 'eu-west-1' },
    });
  });

  it('configures STS requests to time out and reject when no proxy is set', {}, async () => {
    const client = new CredentialsClient({ region: 'eu-west-1', roleChaining: false, awsClientTimeout: 30000 });
    // biome-ignore lint/suspicious/noExplicitAny: any required to read the private request handler
    const config = await (client as any).requestHandler.configProvider;
    expect(config).toMatchObject({ connectionTimeout: 30_000, requestTimeout: 30_000, throwOnRequestTimeout: true });
  });

  it('configures STS requests to time out and reject when a proxy is set', {}, async () => {
    const client = new CredentialsClient({
      region: 'eu-west-1',
      proxyServer: 'http://proxy.example.com:8080',
      roleChaining: false,
      awsClientTimeout: 60000,
    });
    // biome-ignore lint/suspicious/noExplicitAny: any required to read the private request handler
    const config = await (client as any).requestHandler.configProvider;
    expect(config).toMatchObject({ connectionTimeout: 60_000, requestTimeout: 60_000, throwOnRequestTimeout: true });
  });

  it('passes the request handler to the STS client when timeout is set', {}, async () => {
    const client = new CredentialsClient({ region: 'eu-west-1', roleChaining: false, awsClientTimeout: 120_000 });
    // biome-ignore lint/suspicious/noExplicitAny: any required to read the private request handler
    expect(client.stsClient.config.requestHandler).toBe((client as any).requestHandler);
  });

  it(`uses default requestHandler config when no timeout is set`, {}, async () => {
    const client = new CredentialsClient({ region: 'eu-west-1', roleChaining: false });
    // biome-ignore lint/suspicious/noExplicitAny: any required to read the private request handler
    expect((client as any).requestHandler).toBeUndefined();
  });

  it('has no timeout when proxy is used but timeout is unset', {}, async () => {
    const client = new CredentialsClient({
      region: 'eu-west-1',
      proxyServer: 'http://proxy.example.com:8080',
      roleChaining: false,
    });
    // biome-ignore lint/suspicious/noExplicitAny: any required to read the private request handler
    const config = await (client as any).requestHandler.configProvider;
    expect(config.httpsAgent).toBeDefined();
    expect(config.throwOnRequestTimeout).not.toBe(true);
    expect(config.requestTimeout).toBeFalsy();
    expect(config.connectionTimeout).toBeFalsy();
  });
});

describe('STS client timeout integration test', {}, () => {
  let server: Server;
  let endpoint: string;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    // Accept the connection and the request, then never respond.
    server = createServer(() => {});
    server.on('connection', (socket) => sockets.add(socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Provide fake env credentials so the stsClient can send something (instead of erroring cause it can't find any
    // to send); validity doesn't matter
    process.env.AWS_ACCESS_KEY_ID = 'AKIAINTEGTEST';
    process.env.AWS_SECRET_ACCESS_KEY = 'integ-test-secret';
  });

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
  });

  it('rejects a stalled STS request once the timeout elapses', { timeout: 15_000 }, async () => {
    const client = new CredentialsClient({
      region: 'eu-west-1',
      stsEndpoint: endpoint,
      roleChaining: false,
      awsClientTimeout: 500,
    });

    const started = Date.now();
    await expect(client.stsClient.send(new GetCallerIdentityCommand({}))).rejects.toThrow(/timed out|timeout/i);
    // sdk's internal retries should take less than 10 seconds
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
