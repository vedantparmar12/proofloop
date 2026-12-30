import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'proofloop-assist-test-'));
process.env.DATA_DIRECTORY = directory;
const { assistApplication, closeAssistedBrowser, fillAnswer, getQuestions } = await import('../src/assistedApply.js');
const { createCvPdf } = await import('../src/documents.js');
const pdfPath = await createCvPdf('# Ada Lovelace\n\nBuilt analytical systems and improved reliability.', 'approved-cv.pdf');
const profile = { name: 'Ada Lovelace', email: 'ada@example.com', phone: '+44 1234 567890', location: 'London' };
const observations = new EventEmitter();
let submissions = 0;
let visits = 0;
let uploads = 0;
const signIns = [];
const server = createServer(async (request, response) => {
  if (request.url === '/submit') submissions += 1;
  if (request.url === '/observe') {
    let body = '';
    for await (const chunk of request) body += chunk;
    uploads += 1;
    observations.emit('upload', JSON.parse(body));
    response.writeHead(204).end();
    return;
  }
  if (request.url === '/favicon.ico') return response.writeHead(204).end();
  if (request.url === '/session' && request.method === 'POST') {
    let body = '';
    for await (const chunk of request) body += chunk;
    const form = new URLSearchParams(body);
    signIns.push(form.get('email'));
    if (form.get('email') === 'ada@example.com' && form.get('password') === 'right-password') {
      response.writeHead(302, { 'set-cookie': 'session=ok; Path=/', location: '/account' }).end();
    } else {
      response.writeHead(302, { location: '/secure' }).end();
    }
    return;
  }
  if (request.url === '/questions') {
    visits += 1;
    response.setHeader('content-type', 'text/html');
    return response.end(`<!doctype html><form action="/submit" method="post">
      <input name="email" type="email"><label for="r">Resume</label><input id="r" type="file" accept=".pdf">
      <label for="q1">Will you require visa sponsorship?</label><input id="q1" name="q1">
      <label for="q2">Notice period</label><select id="q2" name="q2"><option>Select</option><option>30 days</option><option>60 days</option></select>
      <label for="q3">Anything else?</label><textarea id="q3" name="q3">already written</textarea>
      <button type="submit">Submit</button></form>`);
  }
  if (request.url === '/signup') {
    response.setHeader('content-type', 'text/html');
    return response.end('<!doctype html><form action="/session" method="post"><h2>Create an account</h2><input name="email" type="email"><input name="password" type="password"><input name="confirm" type="password"><button type="submit">Create account</button></form>');
  }
  if (['/secure', '/account'].includes(request.url) && !/session=ok/.test(request.headers.cookie || '')) {
    response.setHeader('content-type', 'text/html');
    return response.end('<!doctype html><form action="/session" method="post"><input name="email" type="email"><input name="password" type="password"><button type="submit">Sign in</button></form>');
  }
  if (request.url === '/account') {
    response.setHeader('content-type', 'text/html');
    return response.end('<!doctype html><p>Welcome back</p>');
  }
  visits += 1;
  response.setHeader('content-type', 'text/html');
  const blocker = request.url === '/login' ? '<input type="password">'
    : request.url === '/captcha' ? '<div class="g-recaptcha">Human verification</div>'
      : request.url === '/solved-captcha' ? '<div class="h-captcha" id="check">Human verification</div><script>setTimeout(() => document.querySelector("#check").remove(), 1200)</script>' : '';
  const cv = request.url === '/listing' ? '' : '<label for="attachment">Resume</label><input id="attachment" type="file" accept="application/pdf">';
  response.end(`<!doctype html><html><body>
    <form><input name="email" type="email" id="newsletter"></form>
    <form action="/submit" method="post" ${request.url === '/hidden' ? 'hidden' : ''}>
      ${blocker}
      <input name="fullName">
      <input name="email" type="email" value="existing@example.com">
      <input name="phone" type="tel">
      <input name="location">
      <input name="name" type="hidden">
      <input name="salary">
      <input type="checkbox" name="consent">
      <textarea name="coverLetter"></textarea>
      ${cv}
      ${request.url === '/ambiguous' ? '<input type="file" name="resume2" accept=".pdf">' : ''}
      <input type="file" name="photo" accept=".pdf">
      <button type="submit">Submit</button>
    </form>
    <script>
      document.querySelector('#attachment')?.addEventListener('change', (event) => {
        const form = event.target.form;
        fetch('/observe', { method: 'POST', body: JSON.stringify({
          name: form.elements.fullName.value,
          email: form.elements.email.value,
          phone: form.elements.phone.value,
          location: form.elements.location.value,
          coverLetter: form.elements.coverLetter.value,
          salary: form.elements.salary.value,
          consent: form.elements.consent.checked,
          hiddenName: form.elements.name.value,
          newsletter: document.querySelector('#newsletter').value,
          file: event.target.files[0]?.name,
          photo: form.elements.photo.files.length,
        }) });
      });
    </script>
  </body></html>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const application = { id: 1, url: `${baseUrl}/apply`, cover_letter: 'A reviewed cover letter.' };

test('fills only empty application fields, attaches the CV, and never submits', async () => {
  const observed = once(observations, 'upload', { signal: AbortSignal.timeout(10000) });
  const result = await assistApplication(application, profile, pdfPath, { headless: true });
  assert.deepEqual(result, { opened: true, filledFields: 4, cvAttached: true, paused: null });
  const [snapshot] = await observed;
  assert.deepEqual(snapshot, {
    name: profile.name, email: 'existing@example.com', phone: profile.phone, location: profile.location,
    coverLetter: application.cover_letter, salary: '', consent: false, hiddenName: '', newsletter: '',
    file: 'approved-cv.pdf', photo: 0,
  });
  assert.equal(submissions, 0);
});

test('reuses the current tab and preserves entered values and attachments', async () => {
  const beforeVisits = visits;
  const beforeUploads = uploads;
  const result = await assistApplication(application, { ...profile, name: 'Replacement' }, pdfPath, { headless: true });
  assert.deepEqual(result, { opened: true, filledFields: 0, cvAttached: false, paused: null });
  assert.equal(visits, beforeVisits);
  assert.equal(uploads, beforeUploads);
  assert.equal(submissions, 0);
});

for (const [index, route] of ['login', 'captcha', 'listing', 'ambiguous', 'hidden'].entries()) {
  test(`pauses without filling or attaching on ${route} pages`, async () => {
    const beforeUploads = uploads;
    const result = await assistApplication({ ...application, id: index + 2, url: `${baseUrl}/${route}` }, profile, pdfPath, { headless: true });
    assert.deepEqual(result, {
      opened: true, filledFields: 0, cvAttached: false,
      paused: { login: 'login', captcha: 'captcha' }[route] || 'manual-form',
      ...(route === 'captcha' ? { challenge: 'recaptcha' } : {}),
    });
    assert.equal(uploads, beforeUploads);
    assert.equal(submissions, 0);
  });
}

test('coalesces concurrent requests for the same application', async () => {
  const beforeVisits = visits;
  const item = { ...application, id: 20 };
  const observed = once(observations, 'upload', { signal: AbortSignal.timeout(10000) });
  const results = await Promise.all([
    assistApplication(item, profile, pdfPath, { headless: true }),
    assistApplication(item, profile, pdfPath, { headless: true }),
  ]);
  await observed;
  assert.deepEqual(results[0], results[1]);
  assert.equal(visits, beforeVisits + 1);
  assert.equal(submissions, 0);
});

test('without a saved login, a sign-in page pauses for the person', async () => {
  const result = await assistApplication({ ...application, id: 40, url: `${baseUrl}/secure` }, profile, pdfPath, { headless: true });
  assert.equal(result.paused, 'login');
  assert.equal(signIns.length, 0);
});

test('a wrong saved password is tried once, then pauses as a failed sign-in', async () => {
  const credentialFor = (url) => (new URL(url).hostname === '127.0.0.1' ? { username: 'ada@example.com', password: 'wrong' } : null);
  const item = { ...application, id: 41, url: `${baseUrl}/secure` };
  assert.equal((await assistApplication(item, profile, pdfPath, { headless: true, credentialFor })).paused, 'login-failed');
  assert.equal((await assistApplication(item, profile, pdfPath, { headless: true, credentialFor })).paused, 'login-failed');
  assert.equal(signIns.length, 1, 'never retried in a loop');
});

test('signs in with the saved login for that site, returns to the posting and fills it', async () => {
  const credentialFor = (url) => (new URL(url).hostname === '127.0.0.1' ? { username: 'ada@example.com', password: 'right-password' } : null);
  const observed = once(observations, 'upload', { signal: AbortSignal.timeout(15000) });
  const result = await assistApplication({ ...application, id: 42, url: `${baseUrl}/secure` }, profile, pdfPath, { headless: true, credentialFor });
  assert.equal(result.paused, null);
  assert.equal(result.signedIn, true);
  assert.equal(result.cvAttached, true);
  await observed;
  assert.equal(submissions, 0, 'signing in never submits the application');
});

test('lists empty screening questions and fills one only when asked', async () => {
  const item = { ...application, id: 46, url: `${baseUrl}/questions` };
  const result = await assistApplication(item, profile, pdfPath, { headless: true });
  assert.equal(result.paused, null);
  const questions = getQuestions(46);
  assert.deepEqual(questions.map((question) => question.label), ['Will you require visa sponsorship?', 'Notice period']);
  assert.deepEqual(questions[1].options, ['30 days', '60 days']);
  await fillAnswer(46, questions[0].ref, 'No');
  await fillAnswer(46, questions[1].ref, '30 days');
  await assert.rejects(fillAnswer(46, '99', 'x'), /no longer on the page/);
  assert.equal(submissions, 0, 'filling answers never submits');
});

test('never uses a saved login on a create-account form', async () => {
  const credentialFor = () => ({ username: 'ada@example.com', password: 'right-password' });
  const before = signIns.length;
  const result = await assistApplication({ ...application, id: 45, url: `${baseUrl}/signup` }, profile, pdfPath, { headless: true, credentialFor });
  assert.equal(result.paused, 'login');
  assert.equal(signIns.length, before, 'nothing was submitted');
});

test('waits while the person solves a CAPTCHA, then carries on filling', async () => {
  const seen = [];
  const observed = once(observations, 'upload', { signal: AbortSignal.timeout(15000) });
  const result = await assistApplication({ ...application, id: 43, url: `${baseUrl}/solved-captcha` }, profile, pdfPath, {
    headless: true, waitForHumanMs: 10000, pollMs: 200, onChallenge: (challenge) => seen.push(challenge.kind),
  });
  assert.deepEqual(seen, ['hcaptcha']);
  assert.equal(result.paused, null);
  assert.equal(result.cvAttached, true);
  await observed;
  assert.equal(submissions, 0);
});

test('stops waiting after the time limit if the CAPTCHA is still there', async () => {
  const started = Date.now();
  const result = await assistApplication({ ...application, id: 44, url: `${baseUrl}/captcha` }, profile, pdfPath, { headless: true, waitForHumanMs: 800, pollMs: 200 });
  assert.equal(result.paused, 'captcha');
  assert.equal(result.challenge, 'recaptcha');
  assert.ok(Date.now() - started >= 700);
});

test('rejects URLs with credentials or non-web schemes', async () => {
  for (const url of ['file:///private', 'javascript:alert(1)', 'https://user:secret@example.com']) {
    await assert.rejects(assistApplication({ ...application, id: 30, url }, profile, pdfPath), /HTTP\(S\)/);
  }
});

test.after(async () => {
  await closeAssistedBrowser();
  const closed = once(server, 'close');
  server.close();
  await closed;
  const { db } = await import('../src/db.js');
  db.close();
  await rm(directory, { recursive: true, force: true });
});
