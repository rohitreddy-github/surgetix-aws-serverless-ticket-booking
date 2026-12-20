/**
 * Runs before `npm run deploy`. Stops if config/dev.json still has placeholder e-mails
 * (spec §12) and reminds about SES sandbox verification.
 */
import { hasPlaceholderEmails, loadConfig } from '../infra/lib/config';

const config = loadConfig();
if (hasPlaceholderEmails(config)) {
  console.error(`
STOP: config/${config.stage}.json still contains REPLACE_ME e-mail addresses.

  alertEmail    receives the budget alerts and CloudWatch alarm notifications
  sesFromEmail  is the sender address of booking e-mails

Edit config/${config.stage}.json (or set SURGETIX_ALERT_EMAIL / SURGETIX_SES_FROM_EMAIL), then retry.
`);
  process.exit(1);
}

console.log(`Preflight OK for stage "${config.stage}" in ${config.region}.
Reminders:
  - SES is in SANDBOX mode: verify BOTH the sender (${config.sesFromEmail}) and every
    recipient address in the SES console (click the link in the verification e-mail).
  - Confirm the SNS subscription e-mail sent to ${config.alertEmail} after the first deploy.
`);
