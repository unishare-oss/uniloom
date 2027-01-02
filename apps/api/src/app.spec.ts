import { NodeSDK } from '@opentelemetry/sdk-node';
import { app } from './app.js';

describe('app', () => {
  it.each(['/health', '/api/health'])('GET %s → 200 ok', async (path) => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it.each(['/api/me', '/api/anything'])(
    'GET %s without a session → 401',
    async (path) => {
      expect((await app.request(path)).status).toBe(401);
    },
  );

  it('names a trace after its route, not after the middleware', async () => {
    const spans: { name: string; route: unknown }[] = [];
    const sdk = new NodeSDK({
      spanProcessors: [
        {
          onStart: () => {},
          onEnd: (span) => {
            spans.push({
              name: span.name,
              route: span.attributes['http.route'],
            });
          },
          forceFlush: async () => {},
          shutdown: async () => {},
        },
      ],
      metricReaders: [],
      logRecordProcessors: [],
    });
    sdk.start();
    await app.request('/api/projects/0190c0de-0000-7000-8000-000000000000');
    await sdk.shutdown();
    // Better Auth adds spans of its own; the request's span ends last.
    expect(spans.at(-1)).toEqual({
      name: 'GET /api/projects/:projectId',
      route: '/api/projects/:projectId',
    });
  });
});
