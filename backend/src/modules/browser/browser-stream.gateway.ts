import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { WebSocket, WebSocketServer as WsServer, type RawData } from 'ws';
import { TokenService } from '../auth/token.service';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { BrowserInputDto } from './browser-input.dto';
import { BrowserSessionService } from './browser-session.service';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The live stream of an in-portal browser session (ADR-087), on `/ws/browser`.
 *
 * Replaces the 1 fps screenshot poll for portals that can open a socket:
 * frames arrive as binary JPEG messages the moment Chromium repaints, and
 * inputs travel back over the same socket in order, so typing reaches the
 * page in sequence without an HTTP round trip and an authorisation query per
 * keystroke. The HTTP screenshot and input routes stay as the fallback.
 *
 * The token is verified and project access checked before a socket is
 * attached to a session, the same two properties the task-event socket holds.
 */
@Injectable()
export class BrowserStreamGateway implements OnModuleDestroy {
  private readonly logger = new Logger(BrowserStreamGateway.name);
  private readonly server = new WsServer({ noServer: true, maxPayload: 16 * 1024 });

  constructor(
    private readonly tokens: TokenService,
    private readonly sessions: BrowserSessionService,
  ) {
    this.server.on('connection', (socket: WebSocket, request: IncomingMessage) => {
      void this.onConnection(socket, request.url ?? '');
    });
  }

  /** Serves upgrades on exactly `path`; other paths are left to other handlers. */
  attach(httpServer: Server, path = '/ws/browser'): void {
    httpServer.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (pathOf(request.url) !== path) return;
      this.server.handleUpgrade(request, socket, head, (ws) => this.server.emit('connection', ws, request));
    });
    this.logger.log(`Browser stream listening on ${path}`);
  }

  private async onConnection(socket: WebSocket, url: string): Promise<void> {
    const params = new URL(url, 'http://localhost').searchParams;
    const token = params.get('token');
    const projectId = params.get('projectId') ?? '';
    if (!token) return socket.close(4401, 'An access token is required');
    if (!UUID_PATTERN.test(projectId)) return socket.close(4400, 'A project id is required');

    let user: AuthenticatedUser;
    try {
      const claims = await this.tokens.verifyAccessToken(token);
      user = {
        userId: claims.sub,
        email: claims.email,
        name: claims.name,
        region: claims.region,
        isAdmin: claims.isAdmin,
      };
    } catch {
      return socket.close(4401, 'The access token is invalid or has expired');
    }

    let detach: (() => void) | null = null;
    let closed = false;
    socket.on('close', () => {
      closed = true;
      detach?.();
    });
    socket.on('error', () => socket.terminate());

    try {
      detach = await this.sessions.watch(user, projectId, {
        frame: (jpeg) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(jpeg, { binary: true });
        },
        url: (next) => send(socket, { type: 'url', url: next }),
        closed: (reason) => socket.close(4410, reason.slice(0, 120)),
        backlog: () => socket.bufferedAmount,
      });
    } catch (error) {
      const status = (error as { status?: number }).status;
      const code = status === 404 ? 4404 : status === 403 ? 4403 : 4400;
      return socket.close(code, ((error as Error).message ?? 'Refused').slice(0, 120));
    }
    if (closed) {
      detach();
      return;
    }

    // One input at a time, in arrival order: keystrokes applied concurrently
    // could reach the page out of order.
    let queue: Promise<void> = Promise.resolve();
    socket.on('message', (raw: RawData, isBinary: boolean) => {
      if (isBinary) return;
      queue = queue.then(() => this.onInput(socket, projectId, raw.toString()));
    });
  }

  private async onInput(socket: WebSocket, projectId: string, raw: string): Promise<void> {
    let message: { type?: string; input?: unknown };
    try {
      message = JSON.parse(raw);
    } catch {
      return send(socket, { type: 'error', message: 'Malformed message' });
    }
    if (message.type !== 'input' || typeof message.input !== 'object' || message.input === null) {
      return send(socket, { type: 'error', message: 'Unknown message' });
    }
    const dto = plainToInstance(BrowserInputDto, message.input);
    const problems = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    if (problems.length > 0) return send(socket, { type: 'error', message: 'Invalid input' });
    try {
      const result = await this.sessions.inputFromViewer(projectId, dto);
      send(socket, { type: 'ack', url: result.url });
    } catch (error) {
      send(socket, { type: 'error', message: (error as Error).message ?? 'The browser did not accept that.' });
      if ((error as { status?: number }).status === 404) socket.close(4410, 'The browser session was closed.');
    }
  }

  onModuleDestroy(): void {
    for (const client of this.server.clients) client.close(1001, 'Server shutting down');
    this.server.close();
  }
}

function send(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

export function pathOf(url: string | undefined): string {
  const value = url ?? '';
  const index = value.indexOf('?');
  return index === -1 ? value : value.slice(0, index);
}
