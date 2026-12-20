import { App, Tags } from 'aws-cdk-lib';
import { ApiStack } from '../lib/api-stack';
import { AuthStack } from '../lib/auth-stack';
import { BookingStack } from '../lib/booking-stack';
import { CicdStack, CiTestAccessStack } from '../lib/cicd-stack';
import { loadConfig } from '../lib/config';
import { DataStack } from '../lib/data-stack';
import { GuardrailsStack } from '../lib/guardrails-stack';
import { MonitoringStack } from '../lib/monitoring-stack';

export function buildApp(app: App = new App()): App {
  const config = loadConfig(app.node.tryGetContext('stage') ?? process.env.SURGETIX_STAGE ?? 'dev');
  const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: config.region };
  const p = `SurgeTix-${config.stage}`;

  const guardrails = new GuardrailsStack(app, `${p}-Guardrails`, { env, config });
  const auth = new AuthStack(app, `${p}-Auth`, { env, config });
  const data = new DataStack(app, `${p}-Data`, { env, config });
  const booking = new BookingStack(app, `${p}-Booking`, { env, config, data, auth });
  const api = new ApiStack(app, `${p}-Api`, { env, config, data, auth, booking });
  new MonitoringStack(app, `${p}-Monitoring`, {
    env,
    config,
    alertTopic: guardrails.alertTopic,
    api: api.api,
    apiFunctions: api.functions,
    booking,
    data,
  });

  // CI/CD stacks are deployed separately (npm run deploy:cicd), see Milestone 7.
  const cicd = new CicdStack(app, 'SurgeTix-Cicd', { env, config });
  new CiTestAccessStack(app, `SurgeTix-CiTestAccess-${config.stage}`, {
    env,
    config,
    provider: cicd.provider,
    data,
    auth,
    booking,
  });

  // Cost-allocation + ownership tags on EVERY resource (spec §3.3).
  Tags.of(app).add('project', 'surgetix');
  Tags.of(app).add('env', config.stage);
  Tags.of(app).add('owner', 'rohit');
  return app;
}

if (require.main === module) {
  buildApp().synth();
}
