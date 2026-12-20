import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { randomBytes, randomInt } from 'node:crypto';

const cognito = new CognitoIdentityProviderClient({});

/**
 * A random password meeting the pool policy (8+ chars, upper, lower, digit).
 * Generated per run and never written to disk or printed.
 */
export function generatePassword(length = 24): string {
  const body = randomBytes(length)
    .toString('base64url')
    .slice(0, length - 3);
  const upper = String.fromCharCode(65 + randomInt(26));
  const lower = String.fromCharCode(97 + randomInt(26));
  const digit = String(randomInt(10));
  return `${body}${upper}${lower}${digit}`;
}

/** SES mailbox-simulator address: accepted in the SES sandbox without verification. */
export function simulatorEmail(username: string): string {
  return `success+${username}@simulator.amazonses.com`;
}

export async function createUser(
  userPoolId: string,
  username: string,
  password: string,
  opts: { email?: string; groups?: string[] } = {},
): Promise<void> {
  await cognito.send(
    new AdminCreateUserCommand({
      UserPoolId: userPoolId,
      Username: username,
      MessageAction: 'SUPPRESS',
      UserAttributes: [
        { Name: 'email', Value: opts.email ?? simulatorEmail(username) },
        { Name: 'email_verified', Value: 'true' },
      ],
    }),
  );
  await cognito.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: userPoolId,
      Username: username,
      Password: password,
      Permanent: true,
    }),
  );
  for (const group of opts.groups ?? []) {
    await cognito.send(
      new AdminAddUserToGroupCommand({
        UserPoolId: userPoolId,
        Username: username,
        GroupName: group,
      }),
    );
  }
}

/** USER_PASSWORD_AUTH login; returns the ID token (sent as the Authorization header). */
export async function login(clientId: string, username: string, password: string): Promise<string> {
  const res = await cognito.send(
    new InitiateAuthCommand({
      ClientId: clientId,
      AuthFlow: 'USER_PASSWORD_AUTH',
      AuthParameters: { USERNAME: username, PASSWORD: password },
    }),
  );
  const token = res.AuthenticationResult?.IdToken;
  if (!token)
    throw new Error(
      `Login for ${username} returned no ID token (challenge: ${res.ChallengeName ?? 'none'})`,
    );
  return token;
}

export async function deleteUser(userPoolId: string, username: string): Promise<void> {
  try {
    await cognito.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username }));
  } catch (err) {
    if (!(err instanceof Error && err.name === 'UserNotFoundException')) throw err;
  }
}
