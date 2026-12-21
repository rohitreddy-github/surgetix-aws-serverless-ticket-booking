import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * Stage configuration, loaded from config/<stage>.json (committed, NO secrets).
 * The two e-mail addresses may be overridden with environment variables so CI can
 * inject them from GitHub repository *variables* without editing the file.
 */
export const ConfigSchema = z.object({
  stage: z.string().regex(/^[a-z0-9-]+$/),
  region: z.string(),
  alertEmail: z.email(),
  sesFromEmail: z.email(),
  budgetUsd: z.number().positive(),
  apiRateLimit: z.number().int().positive(),
  apiBurstLimit: z.number().int().positive(),
  payment: z.object({
    failureRate: z.number().min(0).max(1),
    timeoutRate: z.number().min(0).max(1),
  }),
  holdMinutes: z.number().int().min(1).max(14),
  // EventBridge Pipes starts ONE Step Functions execution per batch, so a batch size
  // above 1 would hand several bookings to one saga. We keep it at exactly 1 (ADR-005).
  pipeBatchSize: z.literal(1),
  corsAllowOrigin: z.string(),
  allowTestOverrides: z.boolean(),
  githubRepo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  githubBranch: z.string(),
  // The OIDC `sub` claim prefix GitHub sends for this repo. Repos using GitHub's immutable
  // subject format send repo:<owner>@<ownerId>/<repo>@<repoId>; read the exact value from
  // `gh api repos/<owner>/<repo>/actions/oidc/customization/sub` (sub_claim_prefix).
  // Defaults to the classic repo:<owner>/<repo>.
  githubSubjectPrefix: z
    .string()
    .regex(/^repo:/)
    .optional(),
  // Set this if the account ALREADY has a GitHub OIDC provider (only one per URL is allowed).
  githubOidcProviderArn: z.string().optional(),
});

export type SurgeTixConfig = z.infer<typeof ConfigSchema>;

export const PLACEHOLDER_EMAIL_MARKER = 'REPLACE_ME';

export function configDir(): string {
  return join(__dirname, '..', '..', 'config');
}

export function loadConfig(stage: string = process.env.SURGETIX_STAGE ?? 'dev'): SurgeTixConfig {
  const raw: unknown = JSON.parse(readFileSync(join(configDir(), `${stage}.json`), 'utf8'));
  const merged = {
    ...(raw as Record<string, unknown>),
    ...(process.env.SURGETIX_ALERT_EMAIL ? { alertEmail: process.env.SURGETIX_ALERT_EMAIL } : {}),
    ...(process.env.SURGETIX_SES_FROM_EMAIL
      ? { sesFromEmail: process.env.SURGETIX_SES_FROM_EMAIL }
      : {}),
  };
  return ConfigSchema.parse(merged);
}

export function hasPlaceholderEmails(config: SurgeTixConfig): boolean {
  return [config.alertEmail, config.sesFromEmail].some((e) => e.includes(PLACEHOLDER_EMAIL_MARKER));
}
