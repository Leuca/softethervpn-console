import { FastifyPluginAsync } from 'fastify';
import { LoginProbe, LoginProbeError } from './loginProbe.js';
import { LoginRateLimiter } from './loginRateLimit.js';
import { cookieOptions, SESSION_COOKIE } from './sessionCookie.js';
import { LoginCredentials, SessionCapacityError, SessionStore } from './sessions.js';
import { UpstreamResolutionError, UpstreamResolver } from './upstreamResolution.js';
import { UpstreamBusyError, withUpstreamSlot } from './upstreamAdmission.js';

interface SessionRoutesOptions {
  loginRateLimiter?: LoginRateLimiter;
  probe: LoginProbe;
  sessions: SessionStore;
  upstreamResolver: UpstreamResolver;
}

const loginBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['host', 'port', 'hub', 'password', 'allowSelfSigned'],
  properties: {
    host: { type: 'string', minLength: 1 },
    port: { type: 'integer', minimum: 1, maximum: 65535 },
    hub: { type: 'string' },
    password: { type: 'string', minLength: 1 },
    allowSelfSigned: { type: 'boolean' },
  },
} as const;

export const registerSessionRoutes: FastifyPluginAsync<SessionRoutesOptions> = async (
  server,
  options,
) => {
  const loginRateLimiter = options.loginRateLimiter ?? new LoginRateLimiter();

  server.post<{ Body: LoginCredentials }>(
    '/login',
    { schema: { body: loginBodySchema } },
    async (request, reply) => {
      const loginCredentials = {
        ...request.body,
        host: request.body.host.trim(),
        hub: request.body.hub.trim(),
      };

      if (!loginCredentials.host) {
        return reply.code(400).send({ error: 'Server host is required.' });
      }

      const retryAfter = loginRateLimiter.tryRecordAttempt(request.ip);
      if (retryAfter !== undefined) {
        return reply
          .header('Retry-After', String(retryAfter))
          .code(429)
          .send({ error: 'Too many login attempts. Try again later.' });
      }

      let credentials;
      try {
        credentials = await options.upstreamResolver.resolve(loginCredentials);
      } catch (error) {
        if (error instanceof UpstreamResolutionError) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        return reply
          .code(502)
          .send({ error: 'The selected server address could not be resolved.' });
      }

      try {
        await withUpstreamSlot(credentials, () => options.probe(credentials));
      } catch (error) {
        if (error instanceof UpstreamBusyError) {
          return reply.header('Retry-After', '1').code(503).send({ error: error.message });
        }
        if (error instanceof LoginProbeError) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        return reply.code(502).send({ error: 'The selected server could not be reached.' });
      }

      let connection;
      try {
        connection = options.sessions.create(credentials);
      } catch (error) {
        if (error instanceof SessionCapacityError) {
          return reply.header('Retry-After', '60').code(503).send({ error: error.message });
        }
        throw error;
      }
      const { owner, id } = connection;
      reply.setCookie(SESSION_COOKIE, owner, cookieOptions(id));

      return {
        authenticated: true,
        connectionId: id,
        host: credentials.host,
        port: credentials.port,
        hub: credentials.hub,
      };
    },
  );

  server.get<{ Params: { id: string } }>('/api/connections/:id/session', async (request) => {
    const { id } = request.params;
    const session = options.sessions.owned(request.cookies[SESSION_COOKIE], id);

    if (!session) {
      return { authenticated: false, certificateRecovery: options.sessions.recovery(request.cookies[SESSION_COOKIE], id) };
    }

    return {
      authenticated: true,
      connectionId: id,
      host: session.host,
      port: session.port,
      hub: session.hub,
    };
  });

  server.post<{ Params: { id: string } }>('/api/connections/:id/logout', async (request, reply) => {
    const { id } = request.params;
    const owner = request.cookies[SESSION_COOKIE];
    if (options.sessions.owned(owner, id) || options.sessions.recovery(owner, id)) {
      options.sessions.delete(id);
      reply.clearCookie(SESSION_COOKIE, cookieOptions(id));
    }

    return reply.code(204).send();
  });
};
