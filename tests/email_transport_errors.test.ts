import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchViaHttpsRelay, dispatchViaSmtpTcp } from '../backend/services/emailService.ts';

test('dispatchViaSmtpTcp returns SMTP_CONNECT_FAILED and releases partial resources when connectFn or getReader throws', async () => {
  // 1. connectFn throws synchronously
  const connectThrow = await dispatchViaSmtpTcp(
    {
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '465',
      SMTP_USER: 'user',
      SMTP_PASS: 'pass',
      SMTP_USE_TLS: 'true',
    } as never,
    {
      fromName: 'SolarCell',
      fromEmail: 'admin@solarcell.au',
      replyTo: null,
      toEmail: 'customer@example.com',
      subject: 'Test',
      bodyText: 'Hello',
      bodyHtml: null,
    },
    undefined,
    () => {
      throw new Error('ECONNREFUSED');
    },
  );
  assert.equal(connectThrow.status, 'FAILED');
  assert.equal(connectThrow.errorCode, 'SMTP_CONNECT_FAILED');

  // 2. getReader() throws after getWriter() succeeds -> releases writer lock and closes socket
  let writerReleased = false;
  let socketClosed = false;
  const readerThrow = await dispatchViaSmtpTcp(
    {
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '465',
      SMTP_USER: 'user',
      SMTP_PASS: 'pass',
      SMTP_USE_TLS: 'true',
    } as never,
    {
      fromName: 'SolarCell',
      fromEmail: 'admin@solarcell.au',
      replyTo: null,
      toEmail: 'customer@example.com',
      subject: 'Test',
      bodyText: 'Hello',
      bodyHtml: null,
    },
    undefined,
    () => ({
      writable: {
        getWriter: () => ({
          releaseLock: () => { writerReleased = true; },
        }),
      },
      readable: {
        getReader: () => {
          throw new Error('reader locked');
        },
      },
      close: async () => { socketClosed = true; },
    } as never),
  );
  assert.equal(readerThrow.status, 'FAILED');
  assert.equal(readerThrow.errorCode, 'SMTP_CONNECT_FAILED');
  assert.equal(writerReleased, true);
  assert.equal(socketClosed, true);
});

test('dispatchViaHttpsRelay uses redirect: manual and returns UNCERTAIN RELAY_REDIRECT on 302', async () => {
  const env = {
    EMAIL_RELAY_URL: 'https://relay.example.com/send',
    EMAIL_RELAY_API_KEY: 'test-key',
    EMAIL_FETCH_OVERRIDE: async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } });
    },
  } as never;

  const result = await dispatchViaHttpsRelay(env, {
    fromName: 'SolarCell',
    fromEmail: 'admin@solarcell.au',
    replyTo: null,
    toEmail: 'customer@example.com',
    toName: null,
    subject: 'Relay redirect test',
    bodyText: 'Hello',
    bodyHtml: null,
    requestId: 'req-relay-302',
  });
  assert.equal(result.status, 'UNCERTAIN');
  assert.equal(result.errorCode, 'RELAY_REDIRECT');
});
