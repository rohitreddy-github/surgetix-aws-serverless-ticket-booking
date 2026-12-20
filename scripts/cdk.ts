/**
 * Thin wrapper around the CDK CLI that applies the `surgetix` AWS profile locally
 * (spec §3.1) and nothing in CI. Usage: tsx scripts/cdk.ts <cdk args...>
 */
import { spawnSync } from 'node:child_process';
import { AWS_PROFILE_NAME, hasEnvCredentials, profileExists } from './lib/aws-env';

const args = process.argv.slice(2);
const command = args[0] ?? 'synth';
const env: NodeJS.ProcessEnv = {
  ...process.env,
  AWS_REGION: process.env.AWS_REGION ?? 'ap-south-1',
};

if (!hasEnvCredentials() && !process.env.AWS_PROFILE) {
  if (profileExists()) {
    env.AWS_PROFILE = AWS_PROFILE_NAME;
  } else if (command !== 'synth') {
    console.error(
      `AWS profile "${AWS_PROFILE_NAME}" not found. Configure it first:\n` +
        `  aws configure sso --profile ${AWS_PROFILE_NAME}   (or: aws configure --profile ${AWS_PROFILE_NAME})`,
    );
    process.exit(1);
  }
}

const result = spawnSync('npx', ['cdk', ...args], {
  stdio: 'inherit',
  env,
  shell: process.platform === 'win32',
});
process.exit(result.status ?? 1);
