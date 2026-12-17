import 'reflect-metadata';
import { createConfiguredApp } from './bootstrap-app.js';
import { loadAuthConfig } from './common/config/auth.config.js';

async function bootstrap(): Promise<void> {
  const config = loadAuthConfig();
  const app = await createConfiguredApp({ config });
  await app.listen(config.apiPort);
  process.stdout.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'info',
      event: 'api.started',
      port: config.apiPort,
      nodeEnv: config.nodeEnv,
    })}\n`,
  );
}

void bootstrap();
