import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { BrowserStreamGateway, pathOf } from './browser-stream.gateway';
import type { FrameViewer } from './browser-session.service';

const PROJECT = '5f0483f4-1d77-46a2-9992-0c0433393698';

describe('BrowserStreamGateway', () => {
  let server: Server;
  let port: number;
  let viewer: FrameViewer | null;
  const detach = jest.fn();
  const tokens = {
    verifyAccessToken: jest.fn(async (token: string) => {
      if (token !== 'good') throw new Error('bad token');
      return { sub: 'u1', email: 'a@b.c', name: 'A', region: 'id', isAdmin: false };
    }),
  };
  const sessions = {
    watch: jest.fn(async (_user: unknown, _projectId: string, v: FrameViewer) => {
      viewer = v;
      return detach;
    }),
    inputFromViewer: jest.fn(async () => ({ url: 'https://acme.odoo.com/odoo' })),
  };

  beforeEach(async () => {
    viewer = null;
    jest.clearAllMocks();
    server = createServer();
    const gateway = new BrowserStreamGateway(tokens as never, sessions as never);
    gateway.attach(server, '/ws/browser');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const connect = (query: string) => new WebSocket(`ws://127.0.0.1:${port}/ws/browser?${query}`);
  const closeCode = (socket: WebSocket) =>
    new Promise<number>((resolve) => socket.on('close', (code) => resolve(code)));

  it('refuses a socket without a valid token before touching the session', async () => {
    expect(await closeCode(connect(`projectId=${PROJECT}`))).toBe(4401);
    expect(await closeCode(connect(`token=bad&projectId=${PROJECT}`))).toBe(4401);
    expect(sessions.watch).not.toHaveBeenCalled();
  });

  it('refuses a malformed project id', async () => {
    expect(await closeCode(connect('token=good&projectId=nope'))).toBe(4400);
  });

  it('relays frames as binary, applies inputs in order, and detaches on close', async () => {
    const socket = connect(`token=good&projectId=${PROJECT}`);
    const frames: Buffer[] = [];
    const acks: unknown[] = [];
    socket.on('message', (data, isBinary) => {
      if (isBinary) frames.push(data as Buffer);
      else acks.push(JSON.parse(data.toString()));
    });
    await new Promise((resolve) => socket.on('open', resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(viewer).not.toBeNull();

    viewer!.frame(Buffer.from([0xff, 0xd8, 0xff]));
    socket.send(JSON.stringify({ type: 'input', input: { type: 'type', text: 'a' } }));
    socket.send(JSON.stringify({ type: 'input', input: { type: 'type', text: 'b' } }));
    socket.send(JSON.stringify({ type: 'input', input: { type: 'evil' } }));
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(frames).toHaveLength(1);
    expect(sessions.inputFromViewer.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      expect.objectContaining({ text: 'a' }),
      expect.objectContaining({ text: 'b' }),
    ]);
    expect(acks).toEqual(
      expect.arrayContaining([
        { type: 'ack', url: 'https://acme.odoo.com/odoo' },
        { type: 'error', message: 'Invalid input' },
      ]),
    );

    socket.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('matches the upgrade path exactly', () => {
    expect(pathOf('/ws/browser?token=x')).toBe('/ws/browser');
    expect(pathOf('/ws')).toBe('/ws');
  });
});
