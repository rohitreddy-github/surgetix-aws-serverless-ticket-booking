// Runs before each integration test file is imported: use the `surgetix` profile locally
// (spec §3.1) so every AWS SDK client created at import time picks it up.
import { applyAwsProfile } from '../../scripts/lib/aws-env';

applyAwsProfile();
process.env.POWERTOOLS_LOG_LEVEL ??= 'SILENT';
