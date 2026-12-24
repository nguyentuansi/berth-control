import type { PageServerLoad } from './$types.js';
import { readSettings } from '$lib/server/test-ops/settings.js';
import { workerStatus } from '$lib/server/test-ops/worker.js';
import { integrationStatus } from '$lib/server/test-ops/integration.js';

export const load: PageServerLoad = async () => ({ settings: readSettings(), worker: workerStatus(), integration: integrationStatus() });
