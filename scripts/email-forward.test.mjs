import assert from 'node:assert/strict';
import test from 'node:test';
import { forwardReceived } from '../supabase/functions/inbound-email/forward.mjs';

const mail = {
  from: 'Fixture Sender <sender@example.org>', to: ['alias@snhpinballclub.com', 'support@snhpinballclub.com'],
  cc: ['cc@example.org'], bcc: ['bcc@example.org'], reply_to: ['Fixture Reply <reply@example.org>'],
  headers: { 'X-Custom': 'discarded' },
  subject: 'Synthetic original', text: 'Plain version', html: '<p>HTML version<img src="cid:fixture"></p>',
  attachments: [
    { id: 'inline', filename: 'inline.png', content_type: 'image/png', content_id: '<fixture>', size: 3 },
    { id: 'document', filename: 'file.txt', content_type: 'text/plain', content_id: null, size: 3 },
  ],
};

function fixture(original = mail, statuses = [200]) {
  const sends = [];
  const requests = [];
  return {
    sends, requests,
    args: {
      inboundId: 'synthetic-inbound', idempotencyKey: 'club-forward/synthetic',
      from: 'Club <forward@snhpinballclub.com>', to: 'fixture@example.org',
      receiveKey: 'receive-fixture', sendKey: 'send-fixture', stillEligible: async () => 'ready',
      getReceived: async id => {
        assert.equal(id, 'synthetic-inbound');
        return Response.json(original);
      },
      fetcher: async (input, init) => {
        const url = new URL(input);
        requests.push(url.href);
        if (url.hostname === 'cdn.resend.app') {
          assert.equal(init.headers, undefined);
          return new Response(new Uint8Array([0, 1, 255]));
        }
        if (url.pathname.includes('/attachments/')) {
          assert.equal(init.headers.Authorization, 'Bearer receive-fixture');
          return Response.json({ download_url: 'https://cdn.resend.app/file?signature=' + requests.length });
        }
        assert.equal(url.pathname, '/emails');
        sends.push(init);
        const status = statuses.shift();
        return Response.json(status === 200 ? { id: 'accepted-fixture' } : { name: 'concurrent_idempotent_requests' }, { status });
      },
    },
  };
}

test('send rejections return safe diagnostic codes without provider content', async () => {
  for (const [status,message,outcome,reason] of [
    [403,'This API key is not authorized to send emails from example.org','configuration','sender_domain'],
    [403,'private details','configuration','send_permission'],
    [401,'private details','configuration','send_permission'],
    [422,'private details','provider_rejected','message_invalid'],
  ]) {
    const {args}=fixture({...mail,attachments:[]});
    args.fetcher=async()=>Response.json({message},{status});
    assert.deepEqual(await forwardReceived(args),{outcome,reason});
  }
});

test('manual Resend forward preserves both message parts and attachment bytes and keeps a single recipient', async () => {
  const f = fixture(mail, [429, 409, 200]);
  assert.deepEqual(await forwardReceived(f.args), { outcome: 'retrying' });
  assert.deepEqual(await forwardReceived(f.args), { outcome: 'retrying' });
  assert.deepEqual(await forwardReceived(f.args), { outcome: 'accepted', providerId: 'accepted-fixture' });
  assert.equal(f.sends.length, 3);
  assert.ok(f.sends.every(send => send.headers['Idempotency-Key'] === f.args.idempotencyKey));
  assert.ok(f.sends.every(send => send.body === f.sends[0].body));
  const payload = JSON.parse(f.sends[0].body);
  assert.deepEqual(payload, {
    from: f.args.from, to: [f.args.to], subject: mail.subject, text: mail.text, html: mail.html,
    reply_to: 'reply@example.org', headers: { 'x-snh-club-forward': '1' },
    attachments: [
      { filename: 'inline.png', content_type: 'image/png', content_id: 'fixture', content: 'AAH/' },
      { filename: 'file.txt', content_type: 'text/plain', content: 'AAH/' },
    ],
  });
});

test('loop guards, bounce classification and last-moment eligibility block delivery', async () => {
  for (const [changes, args, outcome] of [
    [{ headers: { 'X-SNH-Club-Forward': '1' } }, {}, 'loop_blocked'],
    [{ from: 'Forward <forward@snhpinballclub.com>' }, {}, 'loop_blocked'],
    [{ headers: { 'Content-Type': 'multipart/report; report-type=delivery-status' } }, {}, 'bounce_received'],
    [{}, { to: 'another@snhpinballclub.com' }, 'ineligible'],
    [{}, { to: 'route@team.resend.app' }, 'ineligible'],
    [{}, { stillEligible: async () => 'route_changed' }, 'route_changed'],
    [{}, { getReceived: async () => new Response(null, { status: 404 }) }, 'original_unavailable'],
  ]) {
    const f = fixture({ ...mail, ...changes });
    assert.deepEqual(await forwardReceived({ ...f.args, ...args }), { outcome });
    assert.equal(f.sends.length, 0);
  }
});

test('Reply-To falls back to the original sender and permanent rejection is distinct from acceptance', async () => {
  const f = fixture({ ...mail, reply_to: ['invalid@example.org\r\nCc: other@example.org'] }, [422]);
  assert.deepEqual(await forwardReceived(f.args), { outcome: 'provider_rejected', reason: 'message_invalid' });
  assert.equal(JSON.parse(f.sends[0].body).reply_to, 'sender@example.org');
});

test('the signed receipt only commits routing while the scheduled invocation owns forwarding', async () => {
  const { readFile } = await import('node:fs/promises');
  const ts = (await import('typescript')).default;
  const { getInboundSample, isInboundStaging } = await import('../supabase/functions/inbound-email/samples.mjs');
  const { classifyInbound } = await import('../supabase/functions/inbound-email/classify.mjs');
  const input = await readFile(new URL('../supabase/functions/inbound-email/index.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(input.replace(/^import .*;\r?\n/gm, ''),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const calls = [];
  const job = { id: 'job-1', attempt: 1, inbound_id: 'synthetic-inbound', destination: 'fixture@example.org' };
  const replies = {
    snh_claim_inbound_email: [],
    snh_claim_email_forward: [job, null],
    snh_prepare_email_forward: 'ready',
  };
  const client = { rpc: async (name, args) => {
    calls.push([name, args]);
    return { data: name === 'snh_claim_email_forward' ? replies[name].shift() : replies[name] };
  } };
  const env = { SUPABASE_URL: 'https://fixture.supabase.co', INBOUND_EMAIL_WORKER_SECRET: 'scheduled',
    RESEND_INBOUND_WEBHOOK_SECRET: 'signed', RESEND_INBOUND_API_KEY: 'fixture' };
  let handler;
  class Webhook {
    verify(body, headers) {
      if (headers['webhook-signature'] !== 'fixture-signature') throw new Error('invalid');
      return JSON.parse(body);
    }
  }
  new Function('Deno', 'createClient', 'Webhook', 'getInboundSample', 'isInboundStaging', 'classifyInbound',
    'getReceivedEmail', 'forwardReceived', code)(
    { env: { get: key => env[key] }, serve: callback => { handler = callback; } },
    () => client, Webhook, getInboundSample, isInboundStaging, classifyInbound, null,
    async options => {
      assert.equal(options.idempotencyKey, 'club-forward/job-1');
      assert.equal(await options.stillEligible(), 'ready');
      return { outcome: 'accepted', providerId: 'fixture-accepted' };
    },
  );
  const receive = signature => handler(new Request('https://fixture.test', {
    method: 'POST', headers: { 'webhook-signature': signature },
    body: JSON.stringify({ type: 'email.received', data: {
      email_id: job.inbound_id, from: 'sender@example.org', to: mail.to, cc: mail.cc, bcc: mail.bcc,
      subject: mail.subject, created_at: new Date().toISOString(),
    } }),
  }));
  assert.equal((await receive('invalid')).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await receive('fixture-signature')).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'snh_route_inbound_email');
  assert.deepEqual(calls[0][1].p_recipients, [...mail.to, ...mail.cc, ...mail.bcc]);
  assert.equal((await handler(new Request('https://fixture.test', {
    method: 'POST', headers: { 'x-inbound-worker-secret': 'scheduled' },
  }))).status, 200);
  assert.equal(calls.find(([name]) => name === 'snh_finish_email_forward')[1].p_provider, 'fixture-accepted');
});

test('staging can generate an unassigned sample without routing it to a club mailbox', async () => {
  const { readFile } = await import('node:fs/promises');
  const ts = (await import('typescript')).default;
  const { getInboundSample, sampleId } = await import('../supabase/functions/inbound-email/samples.mjs');
  const source = await readFile(new URL('../supabase/functions/inbound-email/send-sample.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source.replace(/^import .*;\r?\n/gm, '').replace('export async', 'async'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let received;
  const send = new Function('Webhook', 'getInboundSample', 'sampleId', 'fetch', code + '\nreturn sendInboundSample;')(
    class { sign() { return 'fixture-signature'; } }, getInboundSample, sampleId,
    async (url, options) => {
      assert.match(url, /\/functions\/v1\/inbound-email$/);
      received = JSON.parse(options.body).data;
      return new Response('OK');
    },
  );
  const url = 'https://eptbdrwmcwogxcjleudv.supabase.co';
  await send(url, 'unassigned', 'fixture-secret');
  assert.deepEqual(received.to, ['unassigned@example.test']);
  assert.match(received.subject, /unassigned address/);
  assert.ok(getInboundSample(received.email_id));
  await send(url, 'message', 'fixture-secret');
  assert.deepEqual(received.to, ['support@snhpinballclub.com']);
});
