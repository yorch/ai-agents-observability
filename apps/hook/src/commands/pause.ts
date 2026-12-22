import { writeFileSync } from 'node:fs';

import { ensureTelemetryHome, pausedPath } from '../lib/paths';

export function runPause(): number {
  ensureTelemetryHome();
  writeFileSync(pausedPath(), '', { encoding: 'utf8' });
  process.stdout.write('Telemetry paused. Run `aiot resume` to resume.\n');
  return 0;
}
