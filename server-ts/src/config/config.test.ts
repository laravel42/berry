import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, loadConfig } from './config.ts';

/**
 * The credential fallbacks, against the environment Compose actually passes.
 *
 * Compose hands an unset variable down as an empty string, so a fallback
 * written with `??` never falls: the empty AgentCore key counted as
 * configured, the clients got no credential, and the default chain found
 * MinIO's key — refused by AWS as an invalid security token.
 */

const base = {
   DATABASE_URL: 'postgres://berry:berry@localhost:5432/berry',
   BERRY_BEDROCK_REGION: 'us-east-1',
   BERRY_BEDROCK_ACCESS_KEY_ID: 'AKIABEDROCK',
   BERRY_BEDROCK_SECRET_ACCESS_KEY: 'bedrock-secret',
};

test('an empty AgentCore key falls through to the Bedrock one', () => {
   const config = loadConfig({
      ...base,
      BERRY_AGENTCORE_ACCESS_KEY_ID: '',
      BERRY_AGENTCORE_SECRET_ACCESS_KEY: '',
      BERRY_AGENTCORE_SESSION_TOKEN: '',
   });
   assert.equal(config.agentCore?.credentials?.accessKeyId, 'AKIABEDROCK');
   assert.equal(config.agentCore?.credentials?.secretAccessKey, 'bedrock-secret');
});

test('a named AgentCore key is preferred over the Bedrock one', () => {
   const config = loadConfig({ ...base, BERRY_AGENTCORE_ACCESS_KEY_ID: 'AKIACORE', BERRY_AGENTCORE_SECRET_ACCESS_KEY: 'core-secret' });
   assert.equal(config.agentCore?.credentials?.accessKeyId, 'AKIACORE');
});

test('no key at all means the default chain, as before', () => {
   const config = loadConfig({ DATABASE_URL: base.DATABASE_URL, BERRY_BEDROCK_REGION: 'us-east-1' });
   assert.equal(config.agentCore?.credentials, null);
});

const BASE_ENV = { DATABASE_URL: 'postgres://berry@localhost/berry' };

test('sign-in auth is off without a secret outside development', () => {
   const config = loadConfig({ ...BASE_ENV, APP_ENV: 'production' });
   assert.equal(config.auth.secret, null);
   assert.equal(config.auth.github, null);
   assert.equal(config.auth.devLogin, false);
});

test('development gets a stable fallback secret so a fresh checkout can sign in', () => {
   const first = loadConfig({ ...BASE_ENV, APP_ENV: 'development' });
   const second = loadConfig({ ...BASE_ENV, APP_ENV: 'development' });
   assert.ok(first.auth.secret && first.auth.secret.length >= 32);
   assert.equal(first.auth.secret, second.auth.secret);
});

test('development without a bucket stores files beside the local database', () => {
   const config = loadConfig({
      ...BASE_ENV,
      APP_ENV: 'development',
      DATABASE_URL: 'pglite:./.berry',
   });
   assert.equal(config.storage?.directory, './.berry/artifacts');
});

test('production without a bucket holds no files', () => {
   const config = loadConfig({ ...BASE_ENV, APP_ENV: 'production' });
   assert.equal(config.storage, null);
});

test('an unset APP_ENV gets neither the fallback secret nor dev login', () => {
   const config = loadConfig({ ...BASE_ENV, AUTH_ALLOW_PASSWORDLESS_LOGIN: 'true' });
   assert.equal(config.auth.secret, null);
   assert.equal(config.auth.devLogin, false);
});

test('DATABASE_IAM_AUTH infers the region from an Aurora hostname', () => {
   const config = loadConfig({
      ...BASE_ENV,
      DATABASE_URL: 'postgres://postgres@berry-1.cluster-example.us-east-1.rds.amazonaws.com:5432/postgres',
      DATABASE_IAM_AUTH: 'true',
   });
   assert.deepEqual(config.databaseIamAuth, {
      region: 'us-east-1',
      sslRejectUnauthorized: true,
   });
});

test('DATABASE_IAM_AUTH=false is off even when the host is RDS', () => {
   const config = loadConfig({
      ...BASE_ENV,
      DATABASE_URL: 'postgres://postgres@berry-1.cluster-example.us-east-1.rds.amazonaws.com/postgres',
      DATABASE_IAM_AUTH: 'false',
   });
   assert.equal(config.databaseIamAuth, null);
});

test('DATABASE_IAM_AUTH without a region is refused', () => {
   assert.throws(
      () =>
         loadConfig({
            ...BASE_ENV,
            DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/berry',
            DATABASE_IAM_AUTH: 'true',
         }),
      (error: unknown) => error instanceof ConfigError && /DATABASE_IAM_AUTH/.test(error.message)
   );
});

test('DATABASE_SSL_REJECT_UNAUTHORIZED=false is honoured for IAM auth', () => {
   const config = loadConfig({
      ...BASE_ENV,
      DATABASE_URL: 'postgres://postgres@berry-1.cluster-example.us-east-1.rds.amazonaws.com/postgres',
      DATABASE_IAM_AUTH: 'true',
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'false',
   });
   assert.equal(config.databaseIamAuth?.sslRejectUnauthorized, false);
});

test('a pglite DATABASE_URL is accepted at boot', () => {
   const config = loadConfig({ DATABASE_URL: 'pglite:./.berry' });
   assert.equal(config.databaseUrl, 'pglite:./.berry');
   assert.equal(config.databaseIamAuth, null);
});

test('an empty pglite directory is refused at boot', () => {
   assert.throws(
      () => loadConfig({ DATABASE_URL: 'pglite:' }),
      (error: unknown) => error instanceof ConfigError && /pglite:/.test(error.message)
   );
});

test('IAM auth is refused with a pglite DATABASE_URL', () => {
   assert.throws(
      () =>
         loadConfig({
            DATABASE_URL: 'pglite:./.berry',
            DATABASE_IAM_AUTH: 'true',
            AWS_REGION: 'us-east-1',
         }),
      (error: unknown) => error instanceof ConfigError && /DATABASE_IAM_AUTH/.test(error.message)
   );
});

test('a short auth secret is refused at boot', () => {
   assert.throws(
      () => loadConfig({ ...BASE_ENV, BERRY_AUTH_SECRET: 'too-short' }),
      (error: unknown) =>
         error instanceof ConfigError && /BERRY_AUTH_SECRET/.test(error.message)
   );
});

test('half a GitHub sign-in credential is refused at boot', () => {
   assert.throws(
      () =>
         loadConfig({
            ...BASE_ENV,
            BERRY_AUTH_SECRET: 'x'.repeat(32),
            BERRY_AUTH_GITHUB_CLIENT_ID: 'Iv1.abc',
         }),
      (error: unknown) =>
         error instanceof ConfigError && /BERRY_AUTH_GITHUB_CLIENT_SECRET/.test(error.message)
   );
});

test('GitHub sign-in in production needs an explicit secret', () => {
   assert.throws(
      () =>
         loadConfig({
            ...BASE_ENV,
            APP_ENV: 'production',
            BERRY_AUTH_GITHUB_CLIENT_ID: 'Iv1.abc',
            BERRY_AUTH_GITHUB_CLIENT_SECRET: 'shh',
         }),
      (error: unknown) => error instanceof ConfigError && /BERRY_AUTH_SECRET/.test(error.message)
   );
});

test('sign-in credentials are separate from the integrations GitHub credential', () => {
   const config = loadConfig({
      ...BASE_ENV,
      BERRY_AUTH_SECRET: 'x'.repeat(32),
      BERRY_AUTH_GITHUB_CLIENT_ID: 'signin-id',
      BERRY_AUTH_GITHUB_CLIENT_SECRET: 'signin-secret',
      GITHUB_CLIENT_ID: 'integration-id',
      GITHUB_CLIENT_SECRET: 'integration-secret',
   });
   assert.deepEqual(config.auth.github, { clientId: 'signin-id', clientSecret: 'signin-secret' });
   assert.deepEqual(config.integrations.github, {
      clientId: 'integration-id',
      clientSecret: 'integration-secret',
   });
   assert.equal(config.integrations.googleOAuth, null);
});

test('BERRY_AUTH_GITHUB_ENABLED=false turns GitHub sign-in off with its credentials set', () => {
   const env = {
      ...BASE_ENV,
      BERRY_AUTH_SECRET: 'x'.repeat(32),
      BERRY_AUTH_GITHUB_CLIENT_ID: 'signin-id',
      BERRY_AUTH_GITHUB_CLIENT_SECRET: 'signin-secret',
   };
   assert.equal(loadConfig({ ...env, BERRY_AUTH_GITHUB_ENABLED: 'false' }).auth.github, null);
   // Unset or empty (Compose passes an unset variable as '') keeps it on.
   assert.notEqual(loadConfig({ ...env, BERRY_AUTH_GITHUB_ENABLED: '' }).auth.github, null);
   assert.notEqual(loadConfig(env).auth.github, null);
});

test('half a Google OAuth client is refused at boot', () => {
   assert.throws(
      () =>
         loadConfig({
            ...BASE_ENV,
            GOOGLE_OAUTH_CLIENT_ID: 'google-client',
         }),
      (error: unknown) =>
         error instanceof ConfigError && /GOOGLE_OAUTH_CLIENT_SECRET/.test(error.message)
   );
});

test('half a LiveKit client is refused at boot', () => {
   assert.throws(
      () =>
         loadConfig({
            ...BASE_ENV,
            LIVEKIT_URL: 'wss://voice.example.livekit.cloud',
            LIVEKIT_API_KEY: 'APItest',
         }),
      (error: unknown) => error instanceof ConfigError && /LIVEKIT_API_SECRET/.test(error.message)
   );
});

test('a LiveKit client without LIVEKIT_AGENT_NAME dispatches berry-voice', () => {
   const config = loadConfig({
      ...BASE_ENV,
      LIVEKIT_URL: 'wss://voice.example.livekit.cloud',
      LIVEKIT_API_KEY: 'APItest',
      LIVEKIT_API_SECRET: 'secret-for-tests-only',
   });
   assert.equal(config.livekit?.agentName, 'berry-voice');
});

test('a LiveKit client is one voice host for the deployment', () => {
   const config = loadConfig({
      ...BASE_ENV,
      LIVEKIT_URL: 'wss://voice.example.livekit.cloud',
      LIVEKIT_API_KEY: 'APItest',
      LIVEKIT_API_SECRET: 'secret-for-tests-only',
      LIVEKIT_AGENT_NAME: 'berry-voice',
   });
   assert.deepEqual(config.livekit, {
      url: 'wss://voice.example.livekit.cloud',
      apiKey: 'APItest',
      apiSecret: 'secret-for-tests-only',
      agentName: 'berry-voice',
   });
});

test('a Google OAuth client is one registered client for the deployment', () => {
   const config = loadConfig({
      ...BASE_ENV,
      GOOGLE_OAUTH_CLIENT_ID: 'google-client',
      GOOGLE_OAUTH_CLIENT_SECRET: 'google-secret',
   });
   assert.deepEqual(config.integrations.googleOAuth, {
      clientId: 'google-client',
      clientSecret: 'google-secret',
   });
});

test('development does not treat the API public URL as the app origin', () => {
   const config = loadConfig({
      ...BASE_ENV,
      APP_ENV: 'development',
      BERRY_PUBLIC_URL: 'http://localhost:4000',
   });
   assert.equal(config.auth.baseUrl, 'http://localhost:3000');
   assert.equal(config.integrations.publicUrl, 'http://localhost:4000');
});

test('the auth base URL is the app origin, and both origins are trusted', () => {
   const config = loadConfig({
      ...BASE_ENV,
      BERRY_AUTH_SECRET: 'x'.repeat(32),
      BERRY_APP_URL: 'https://app.berry.test/',
      BERRY_PUBLIC_URL: 'https://api.berry.test',
   });
   assert.equal(config.auth.baseUrl, 'https://app.berry.test');
   assert.deepEqual(config.auth.trustedOrigins, [
      'https://app.berry.test',
      'https://api.berry.test',
   ]);
});

test('extra trusted origins are added, and rubbish among them is dropped', () => {
   const config = loadConfig({
      ...BASE_ENV,
      BERRY_AUTH_SECRET: 'x'.repeat(32),
      BERRY_APP_URL: 'https://app.berry.test',
      BERRY_AUTH_TRUSTED_ORIGINS: 'http://192.168.0.86:3000/, not-a-url ,https://app.berry.test',
   });
   assert.deepEqual(config.auth.trustedOrigins, [
      'https://app.berry.test',
      'http://192.168.0.86:3000',
   ]);
});

test('trusted proxies always include loopback, and a bad entry is a problem', () => {
   assert.deepEqual(loadConfig({ ...BASE_ENV }).auth.trustedProxies, ['127.0.0.1', '::1']);
   const config = loadConfig({
      ...BASE_ENV,
      BERRY_TRUSTED_PROXIES: ' 172.17.0.1, 10.0.0.0/8 ,fd00::/8, 127.0.0.1',
   });
   assert.deepEqual(config.auth.trustedProxies, [
      '127.0.0.1',
      '::1',
      '172.17.0.1',
      '10.0.0.0/8',
      'fd00::/8',
   ]);
   for (const bad of ['proxy.local', '10.0.0.0/33', '10.0.0.0/x', 'fd00::/129']) {
      assert.throws(
         () => loadConfig({ ...BASE_ENV, BERRY_TRUSTED_PROXIES: bad }),
         /BERRY_TRUSTED_PROXIES/
      );
   }
});

test('the runtime reaches Berry at its own address, not the browser one', () => {
   const config = loadConfig({
      ...BASE_ENV,
      BERRY_PUBLIC_URL: 'https://berry.test',
      BERRY_RUNTIME_CALLBACK_URL: 'http://berry-api:4000/',
   });
   assert.equal(config.runtime.callbackUrl, 'http://berry-api:4000');
   assert.equal(loadConfig({ ...BASE_ENV }).runtime.callbackUrl, null);
});

test('Cloudflare mail provider fills authenticated SMTP on port 465', () => {
   const config = loadConfig({
      ...BASE_ENV,
      APP_ENV: 'production',
      BERRY_AUTH_SECRET: 'x'.repeat(32),
      BERRY_MAIL_PROVIDER: 'cloudflare',
      BERRY_MAIL_FROM: 'Berry <noreply@example.com>',
      BERRY_SMTP_PASS: 'cf-api-token',
   });
   assert.deepEqual(config.auth.mail, {
      from: 'Berry <noreply@example.com>',
      smtp: {
         host: 'smtp.mx.cloudflare.net',
         port: 465,
         secure: true,
         user: 'api_token',
         pass: 'cf-api-token',
      },
   });
});

test('Cloudflare mail provider refuses to boot without an SMTP password', () => {
   assert.throws(
      () =>
         loadConfig({
            ...BASE_ENV,
            APP_ENV: 'production',
            BERRY_AUTH_SECRET: 'x'.repeat(32),
            BERRY_MAIL_PROVIDER: 'cloudflare',
         }),
      (error: unknown) =>
         error instanceof ConfigError && /BERRY_SMTP_PASS|cloudflare/.test(error.message)
   );
});

test('an explicit SMTP host still wins over the Cloudflare mail provider', () => {
   const config = loadConfig({
      ...BASE_ENV,
      APP_ENV: 'development',
      BERRY_MAIL_PROVIDER: 'cloudflare',
      BERRY_SMTP_HOST: 'smtp.example.com',
      BERRY_SMTP_PORT: '587',
      BERRY_SMTP_USER: 'mailer',
      BERRY_SMTP_PASS: 'secret',
   });
   assert.deepEqual(config.auth.mail, {
      from: 'Berry <noreply@localhost>',
      smtp: {
         host: 'smtp.example.com',
         port: 587,
         secure: false,
         user: 'mailer',
         pass: 'secret',
      },
   });
});

test('dev login needs both the flag and a development environment', () => {
   assert.equal(
      loadConfig({ ...BASE_ENV, APP_ENV: 'development', AUTH_ALLOW_PASSWORDLESS_LOGIN: 'true' })
         .auth.devLogin,
      true
   );
   assert.equal(
      loadConfig({
         ...BASE_ENV,
         APP_ENV: 'production',
         BERRY_AUTH_SECRET: 'x'.repeat(32),
         AUTH_ALLOW_PASSWORDLESS_LOGIN: 'true',
      }).auth.devLogin,
      false
   );
});

test('the runtime section reads the local runtime URL and token lifetime', () => {
   const config = loadConfig({
      ...base,
      BERRY_AGENT_RUNTIME_URL: 'http://agent-runtime:8080/',
      BERRY_TASK_TOKEN_TTL_SECONDS: '3600',
   });
   assert.equal(config.runtime.agentRuntimeUrl, 'http://agent-runtime:8080');
   assert.equal(config.runtime.tokenTtlSeconds, 3600);
   assert.equal(config.runtime.concurrency, 4);
   assert.equal(config.runtime.interactiveConcurrency, 4);
});

test('run and interactive concurrency are read from the environment', () => {
   const config = loadConfig({ ...base, BERRY_MAX_CONCURRENCY: '6', BERRY_INTERACTIVE_CONCURRENCY: '3' });
   assert.equal(config.runtime.concurrency, 6);
   assert.equal(config.runtime.interactiveConcurrency, 3);
   assert.equal(config.agents.concurrency, 6);
   const fallback = loadConfig({ ...base, BERRY_INTERACTIVE_CONCURRENCY: 'none' });
   assert.equal(fallback.runtime.interactiveConcurrency, 4);
});

test('the runtime section needs no Bedrock region: the server calls no model', () => {
   const config = loadConfig({ ...base, BERRY_BEDROCK_REGION: '', AWS_REGION: '' });
   assert.equal(config.runtime.defaultModel, '');
});

/**
 * The App's slug, which is how an install can be offered before Berry holds an
 * App of its own. It names a public page — https://github.com/apps/<slug> — so
 * it is configuration rather than a secret, and a malformed one is refused here
 * rather than becoming a link that 404s on GitHub.
 */
test('the App slug is read from the environment and is not a secret', () => {
   const config = loadConfig({ ...BASE_ENV, BERRY_GITHUB_APP_SLUG: 'berry-circle' });
   assert.equal(config.auth.githubAppSlug, 'berry-circle');
});

test('an unset App slug is null rather than an empty string', () => {
   assert.equal(loadConfig({ ...BASE_ENV, BERRY_GITHUB_APP_SLUG: '' }).auth.githubAppSlug, null);
});

test('a slug that could not be a GitHub App name is refused', () => {
   assert.throws(
      () => loadConfig({ ...BASE_ENV, BERRY_GITHUB_APP_SLUG: 'https://github.com/apps/berry' }),
      (error: unknown) => error instanceof ConfigError && /BERRY_GITHUB_APP_SLUG/.test(error.message)
   );
});

test('the ceilings on handing work around are deployment-wide, with defaults, and zero turns one off', () => {
   assert.deepEqual(loadConfig(base).organization, { maxDelegationDepth: 3, maxDelegationsPerRun: 5, handoffWindow: 4, handoffMinUniqueAgents: 3 });
   const set = loadConfig({ ...base, BERRY_DELEGATION_MAX_DEPTH: '2', BERRY_DELEGATIONS_PER_RUN: '0', BERRY_HANDOFF_WINDOW: '6', BERRY_HANDOFF_MIN_UNIQUE_AGENTS: 'many' }).organization;
   assert.deepEqual(set, { maxDelegationDepth: 2, maxDelegationsPerRun: 0, handoffWindow: 6, handoffMinUniqueAgents: 3 });
});

test('containers are published and reached on loopback unless the server is told it is a container itself', () => {
   assert.deepEqual(loadConfig(base).docker, { publishAddr: '127.0.0.1', hostAddr: '127.0.0.1' });
   assert.equal(loadConfig(base).previews.root, null);
   const contained = loadConfig({ ...base, BERRY_DOCKER_PUBLISH_ADDR: '172.17.0.1', BERRY_DOCKER_HOST_ADDR: 'host.docker.internal', BERRY_PREVIEW_ROOT: '/var/lib/berry/previews' });
   assert.deepEqual(contained.docker, { publishAddr: '172.17.0.1', hostAddr: 'host.docker.internal' });
   assert.equal(contained.previews.root, '/var/lib/berry/previews');
   // What is not an address never reaches a docker argument or a URL.
   assert.deepEqual(loadConfig({ ...base, BERRY_DOCKER_PUBLISH_ADDR: '0.0.0.0 --privileged', BERRY_DOCKER_HOST_ADDR: 'a/b', BERRY_PREVIEW_ROOT: 'relative' }).docker, { publishAddr: '127.0.0.1', hostAddr: '127.0.0.1' });
});
