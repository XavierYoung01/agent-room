/**
 * HTTP control server for runner management
 * Provides endpoints for listing sessions, stopping sessions, and runner shutdown
 *
 * Every request needs the per-Runner bearer token and a loopback Host. The
 * only exception is a token-less `/session-started` report, which is passed to
 * `authorizeLegacySessionReport` so wrappers started by an earlier Runner
 * generation can still report as themselves after an upgrade.
 */

import fastify, { type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { logger } from '@/ui/logger';
import { Metadata } from '@/api/types';
import { TrackedSession } from './types';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/rpcTypes';
import { createRunnerControlToken, hasRunnerControlToken, isRunnerControlHost } from './controlAuth';

export type LegacySessionReport = {
  sessionId: string;
  metadata: Metadata;
  /** Client end of the loopback connection, for kernel peer lookup. */
  remotePort: number;
  /** Runner end of the loopback connection. */
  localPort: number;
};

export function startRunnerControlServer({
  getChildren,
  stopSession,
  spawnSession,
  requestShutdown,
  onHappySessionWebhook,
  authorizeLegacySessionReport,
  token = createRunnerControlToken()
}: {
  getChildren: () => TrackedSession[];
  stopSession: (sessionId: string) => Promise<'stopped' | 'already_gone' | 'still_alive'>;
  spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
  requestShutdown: () => void;
  onHappySessionWebhook: (sessionId: string, metadata: Metadata) => void;
  /** Must fail closed; called only for a token-less `/session-started`. */
  authorizeLegacySessionReport?: (report: LegacySessionReport) => Promise<boolean>;
  token?: string;
}): Promise<{ port: number; token: string; stop: () => Promise<void> }> {
  return new Promise((resolve) => {
    const app = fastify({
      logger: false // We use our own logger
    });
    let listeningPort = 0;
    const legacyReports = new WeakSet<FastifyRequest>();

    // Runs before body parsing, so unauthenticated bodies are never parsed.
    app.addHook('onRequest', async (request, reply) => {
      if (!listeningPort || !isRunnerControlHost(request.headers.host, listeningPort)) {
        logger.debug('[CONTROL SERVER] Rejected request with a non-loopback Host');
        return reply.code(403).send({ error: 'Forbidden' });
      }
      const authorization = request.headers.authorization;
      if (authorization === undefined && authorizeLegacySessionReport
        && request.method === 'POST' && request.raw.url === '/session-started') {
        legacyReports.add(request);
        return;
      }
      if (!hasRunnerControlToken(authorization, token)) {
        logger.debug(`[CONTROL SERVER] Rejected unauthenticated ${request.method} request`);
        return reply.code(401).send({ error: 'Unauthorized' });
      }
    });

    // Set up Zod type provider
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>();

    // Session reports itself after creation
    typed.post('/session-started', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          metadata: z.any() // Metadata type from API
        }),
        response: {
          200: z.object({
            status: z.literal('ok')
          }),
          401: z.object({
            error: z.string()
          })
        }
      }
    }, async (request, reply) => {
      const { sessionId, metadata } = request.body;

      if (legacyReports.has(request)) {
        const allowed = await (authorizeLegacySessionReport?.({
          sessionId,
          metadata,
          remotePort: request.socket.remotePort ?? 0,
          localPort: request.socket.localPort ?? 0
        }) ?? Promise.resolve(false)).catch(() => false);
        if (!allowed) {
          logger.debug(`[CONTROL SERVER] Rejected token-less session report: ${sessionId}`);
          reply.code(401);
          return { error: 'Unauthorized' };
        }
        logger.debug(`[CONTROL SERVER] Accepted verified legacy session report: ${sessionId}`);
      }

      logger.debug(`[CONTROL SERVER] Session started: ${sessionId}`);
      onHappySessionWebhook(sessionId, metadata);

      return { status: 'ok' as const };
    });

    // List all tracked sessions
    typed.post('/list', {
      schema: {
        response: {
          200: z.object({
            children: z.array(z.object({
              startedBy: z.string(),
              happySessionId: z.string(),
              pid: z.number()
            }))
          })
        }
      }
    }, async () => {
      const children = getChildren();
      logger.debug(`[CONTROL SERVER] Listing ${children.length} sessions`);
      return { 
        children: children
          .filter(child => child.happySessionId !== undefined)
          .map(child => ({
            startedBy: child.startedBy,
            happySessionId: child.happySessionId!,
            pid: child.pid
          }))
      }
    });

    // Stop specific session
    typed.post('/stop-session', {
      schema: {
        body: z.object({
          sessionId: z.string()
        }),
        response: {
          200: z.object({
            status: z.enum(['stopped', 'already_gone', 'still_alive'])
          })
        }
      }
    }, async (request) => {
      const { sessionId } = request.body;

      logger.debug(`[CONTROL SERVER] Stop session request: ${sessionId}`);
      const status = await stopSession(sessionId);
      return { status };
    });

    // Spawn new session
    typed.post('/spawn-session', {
      schema: {
        body: z.object({
          directory: z.string(),
          sessionId: z.string().optional(),
          sessionType: z.enum(['simple', 'worktree']).optional(),
          worktreeName: z.string().optional()
        }),
        response: {
          200: z.object({
            success: z.boolean(),
            sessionId: z.string().optional(),
            nativeSessionId: z.string().optional(),
            providerStoreFingerprint: z.string().optional(),
            approvedNewDirectoryCreation: z.boolean().optional()
          }),
          409: z.object({
            success: z.boolean(),
            requiresUserApproval: z.boolean().optional(),
            actionRequired: z.string().optional(),
            directory: z.string().optional()
          }),
          500: z.object({
            success: z.boolean(),
            error: z.string().optional()
          })
        }
      }
    }, async (request, reply) => {
      const { directory, sessionId, sessionType, worktreeName } = request.body;

      logger.debug(`[CONTROL SERVER] Spawn session request: dir=${directory}, sessionId=${sessionId || 'new'}`);
      const result = await spawnSession({ directory, sessionId, sessionType, worktreeName });

      switch (result.type) {
        case 'success':
          // Check if sessionId exists, if not return error
          if (!result.sessionId) {
            reply.code(500);
            return {
              success: false,
              error: 'Failed to spawn session: no session ID returned'
            };
          }
          return {
            success: true,
            sessionId: result.sessionId,
            ...(result.nativeSessionId ? { nativeSessionId: result.nativeSessionId } : {}),
            ...(result.providerStoreFingerprint ? { providerStoreFingerprint: result.providerStoreFingerprint } : {}),
            approvedNewDirectoryCreation: true
          };
        
        case 'requestToApproveDirectoryCreation':
          reply.code(409); // Conflict - user input needed
          return { 
            success: false,
            requiresUserApproval: true,
            actionRequired: 'CREATE_DIRECTORY',
            directory: result.directory
          };
        
        case 'error':
          reply.code(500);
          return { 
            success: false,
            error: result.errorMessage
          };
      }
    });

    // Stop runner
    typed.post('/stop', {
      schema: {
        response: {
          200: z.object({
            status: z.string()
          })
        }
      }
    }, async () => {
      logger.debug('[CONTROL SERVER] Stop runner request received');

      // Give time for response to arrive
      setTimeout(() => {
        logger.debug('[CONTROL SERVER] Triggering runner shutdown');
        requestShutdown();
      }, 50);

      return { status: 'stopping' };
    });

    app.listen({ port: 0, host: '127.0.0.1' }, (err, address) => {
      if (err) {
        logger.debug('[CONTROL SERVER] Failed to start:', err);
        throw err;
      }

      const port = parseInt(address.split(':').pop()!);
      listeningPort = port;
      logger.debug(`[CONTROL SERVER] Started on port ${port}`);

      resolve({
        port,
        token,
        stop: async () => {
          logger.debug('[CONTROL SERVER] Stopping server');
          await app.close();
          logger.debug('[CONTROL SERVER] Server stopped');
        }
      });
    });
  });
}
