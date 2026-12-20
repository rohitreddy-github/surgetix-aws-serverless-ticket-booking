import { describe, expect, it } from 'vitest';
import { intArg, parseArgs } from '../../scripts/lib/args';
import { estimateCost } from '../../scripts/lib/estimate';
import { mapOutputs } from '../../scripts/lib/outputs';
import { generatePassword, simulatorEmail } from '../../scripts/lib/cognito-users';
import { hasPlaceholderEmails, loadConfig } from '../../infra/lib/config';

describe('parseArgs', () => {
  it('supports --k v, --k=v and boolean flags', () => {
    const args = parseArgs(['--users', '200', '--capacity=500', '--yes']);
    expect(args.get('users')).toBe('200');
    expect(args.get('capacity')).toBe('500');
    expect(args.get('yes')).toBe('true');
    expect(intArg(args, 'users', 1)).toBe(200);
    expect(intArg(args, 'missing', 7)).toBe(7);
    expect(() => intArg(parseArgs(['--users', 'x']), 'users', 1)).toThrow();
  });
});

describe('estimateCost', () => {
  it('scales with the number of requests and stays a small positive number', () => {
    const small = estimateCost({ totalRequests: 500, capacity: 500 });
    const big = estimateCost({ totalRequests: 10_000, capacity: 500 });
    expect(small.totalUsd).toBeGreaterThan(0);
    expect(big.totalUsd).toBeGreaterThan(small.totalUsd);
    // Guard against a units bug: the full run must stay far below the $10 budget.
    expect(big.totalUsd).toBeLessThan(10);
    expect(big.lines.map((l) => l.item)).toContain('Step Functions transitions');
  });
});

describe('mapOutputs', () => {
  const flat = {
    ApiUrl: 'https://x.execute-api.ap-south-1.amazonaws.com/dev',
    UserPoolId: 'p',
    UserPoolClientId: 'c',
    EventsTableName: 'e',
    BookingsTableName: 'b',
    TicketsTableName: 't',
    PaymentsTableName: 'pay',
    TicketsBucketName: 'bucket',
    BookingQueueUrl: 'q',
    BookingDlqUrl: 'dlq',
    SagaFailuresQueueUrl: 'sf',
    EventConsumersDlqUrl: 'ec',
    StateMachineArn: 'arn',
    EventBusName: 'bus',
    HoldSweeperFunctionName: 'sweeper',
  };
  it('maps CloudFormation outputs and normalises the API URL', () => {
    const out = mapOutputs(flat);
    expect(out.apiUrl.endsWith('/dev/')).toBe(true);
    expect(out.holdSweeperFunctionName).toBe('sweeper');
  });
  it('names every missing output', () => {
    expect(() => mapOutputs({ ApiUrl: 'x' })).toThrow(/UserPoolId/);
  });
});

describe('test-user helpers', () => {
  it('generates passwords that satisfy the pool policy, never twice the same', () => {
    const a = generatePassword();
    expect(a.length).toBeGreaterThanOrEqual(8);
    expect(a).toMatch(/[A-Z]/);
    expect(a).toMatch(/[a-z]/);
    expect(a).toMatch(/[0-9]/);
    expect(generatePassword()).not.toBe(a);
  });
  it('uses the SES mailbox simulator for test users', () => {
    expect(simulatorEmail('loadtest-0001')).toBe('success+loadtest-0001@simulator.amazonses.com');
  });
});

describe('config', () => {
  it('loads dev config and detects placeholder e-mails (preflight stops deploys)', () => {
    const config = loadConfig('dev');
    expect(config.region).toBe('ap-south-1');
    expect(config.pipeBatchSize).toBe(1);
    expect(hasPlaceholderEmails({ ...config, alertEmail: 'REPLACE_ME@example.com' })).toBe(true);
    expect(hasPlaceholderEmails({ ...config, alertEmail: 'a@b.co', sesFromEmail: 'c@d.co' })).toBe(
      false,
    );
  });
  it('prod config keeps data (PITR) and disables test overrides', () => {
    const prod = loadConfig('prod');
    expect(prod.allowTestOverrides).toBe(false);
    expect(prod.corsAllowOrigin).not.toBe('*');
  });
});
