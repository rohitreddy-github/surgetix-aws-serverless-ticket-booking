import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const AWS_PROFILE_NAME = 'surgetix';

/** True when credentials are supplied by the environment (CI via OIDC, or explicit env vars). */
export function hasEnvCredentials(): boolean {
  return Boolean(
    process.env.CI ||
    process.env.AWS_ACCESS_KEY_ID ||
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE ||
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
  );
}

/** Does ~/.aws/config or ~/.aws/credentials define the `surgetix` profile? */
export function profileExists(name = AWS_PROFILE_NAME): boolean {
  const files = [join(homedir(), '.aws', 'config'), join(homedir(), '.aws', 'credentials')];
  return files.some((f) => {
    if (!existsSync(f)) return false;
    const text = readFileSync(f, 'utf8');
    return text.includes(`[profile ${name}]`) || text.includes(`[${name}]`);
  });
}

/**
 * All local commands use the named profile `surgetix` (spec §3.1). In CI the OIDC
 * credentials come from the environment, so no profile is set there.
 * Credentials are never read, printed or written by our scripts: the AWS SDK resolves them.
 */
export function applyAwsProfile(region = 'ap-south-1'): void {
  process.env.AWS_REGION ??= region;
  process.env.AWS_DEFAULT_REGION ??= region;
  if (!hasEnvCredentials() && !process.env.AWS_PROFILE) {
    process.env.AWS_PROFILE = AWS_PROFILE_NAME;
  }
}
