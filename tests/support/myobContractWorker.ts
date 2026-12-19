import { productionAuthenticationService } from '../../backend/workers/auth.ts';
import { createWorker } from '../../backend/index.ts';

type ContractWorkerEnv = Parameters<ReturnType<typeof createWorker>['fetch']>[1] & {
  ENVIRONMENT?: string;
  TEST_SECRET?: string;
  TEST_CLOCK_BASE_MS?: string;
};

let clockOffsetMs = 0;

export default {
  async fetch(request: Request, env: ContractWorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/__test/advance-clock') {
      if (env.ENVIRONMENT !== 'test' || !env.TEST_SECRET || request.headers.get('X-Fixture-Secret') !== env.TEST_SECRET) {
        return new Response('Forbidden', { status: 403 });
      }
      const body = (await request.json()) as { deltaMs?: number };
      if (typeof body.deltaMs === 'number' && Number.isFinite(body.deltaMs)) {
        clockOffsetMs += body.deltaMs;
      }
      const base = Number(env.TEST_CLOCK_BASE_MS || Date.now());
      return Response.json({ nowMs: base + clockOffsetMs });
    }

    const base = Number(env.TEST_CLOCK_BASE_MS || Date.now());
    const worker = createWorker(productionAuthenticationService, () => base + clockOffsetMs);
    return worker.fetch(request, env);
  },
};
