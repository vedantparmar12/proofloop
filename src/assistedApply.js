import path from 'node:path';
import { chromium } from 'playwright-core';
import { dataDirectory } from './db.js';
import { CHALLENGE_SELECTORS as CAPTCHA_SELECTORS, classifyChallenge } from './challenge.js';

let contextPromise;
const sessions = new Map();
const pending = new Map();

export async function assistApplication(application, profile, pdfPath, options = {}) {
  if (pending.has(application.id)) return pending.get(application.id);
  const operation = fillApplication(application, profile, pdfPath, options);
  pending.set(application.id, operation);
  try {
    return await operation;
  } finally {
    pending.delete(application.id);
  }
}

async function fillApplication(application, profile, pdfPath, options) {
  const url = new URL(application.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('The application URL must be HTTP(S) and contain no credentials');
  }

  const context = await getBrowserContext(options);
  let session = sessions.get(application.id);
  if (!session || session.page.isClosed()) {
    const page = await context.newPage();
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    session = { page, origin: new URL(page.url()).origin };
    sessions.set(application.id, session);
  }
  const { page } = session;
  await page.bringToFront();
  const result = { opened: true, filledFields: 0, cvAttached: false, paused: null };
  if (new URL(page.url()).origin !== session.origin) {
    return { ...result, paused: 'different-site' };
  }

  const blocked = await waitOutChallenge(page, options);
  if (blocked) return { ...result, ...blocked };

  // Two-step sign-in (email on one page, password on the next): enter the
  // saved username, press Next, and carry on below once the password shows.
  const identifier = await firstVisible(page, ['input[type="password"]']) ? null : await identifierStep(page);
  if (identifier) {
    const credential = options.credentialFor?.(page.url());
    if (!credential) return { ...result, paused: 'login' };
    if (session.loginTried || session.identifierTried) return { ...result, paused: 'login-failed' };
    const typed = await identifier.field.inputValue();
    // Something already typed for another account is the person's choice; leave it.
    if (typed && typed.trim().toLowerCase() !== credential.username.trim().toLowerCase()) return { ...result, paused: 'login' };
    session.identifierTried = true;
    if (!typed) await identifier.field.fill(credential.username);
    await identifier.next.click();
    const step = await waitForPasswordStep(page);
    if (new URL(page.url()).origin !== session.origin) return { ...result, paused: 'different-site' };
    const afterNext = await waitOutChallenge(page, options);
    if (afterNext) return { ...result, ...afterNext };
    // No password field (a sign-in link sent by email, a passkey, an error): the person finishes it.
    if (!step && !await firstVisible(page, ['input[type="password"]'])) return { ...result, paused: 'login' };
  }

  // A sign-in page: use the saved login for this exact site, once per tab.
  if (await firstVisible(page, ['input[type="password"]'])) {
    const credential = options.credentialFor?.(page.url());
    if (!credential) return { ...result, paused: 'login' };
    if (session.loginTried) return { ...result, paused: 'login-failed' };
    // Never use a saved login on a form that creates an account; that is the person's step.
    if (await looksLikeSignUp(page)) return { ...result, paused: 'login' };
    session.loginTried = true;
    const outcome = await signIn(page, credential);
    if (outcome !== 'ok') return { ...result, paused: outcome };
    if (new URL(page.url()).origin !== session.origin) return { ...result, paused: 'different-site' };
    const afterSignIn = await waitOutChallenge(page, options);
    if (afterSignIn) return { ...result, ...afterSignIn };
    // Still on a sign-in step (the password page, or back at the email step): it did not work.
    if (await firstVisible(page, ['input[type="password"]']) || await identifierStep(page)) return { ...result, paused: 'login-failed' };
    result.signedIn = true;
    // Sites often land on an account page after sign-in; go back to the posting.
    if (page.url() !== url.href) await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const onPosting = await waitOutChallenge(page, options);
    if (onPosting) return { ...result, ...onPosting };
  }

  // A resume input anchors contact fields to an application, not a newsletter or login form.
  const uploads = page.locator('form input[type="file"]');
  const candidates = [];
  for (let index = 0; index < await uploads.count(); index += 1) {
    const field = uploads.nth(index);
    const identity = await field.evaluate((input) => [
      input.name, input.id, input.getAttribute('aria-label'),
      ...Array.from(input.labels || [], (label) => label.textContent),
    ].filter(Boolean).join(' '));
    const accept = (await field.getAttribute('accept') || '').toLowerCase();
    if (!/resume|résumé|\bcv\b|\bcv[_-]?(file|upload)/i.test(identity)) continue;
    if (accept && !accept.split(',').some((type) => ['.pdf', 'application/pdf', 'application/*', '*/*'].includes(type.trim()))) continue;
    const form = field.locator('xpath=ancestor::form');
    if (await field.isEnabled() && await form.isVisible()) candidates.push({ field, form });
  }
  if (candidates.length !== 1) return { ...result, paused: 'manual-form' };
  const { field, form } = candidates[0];

  result.filledFields += await fillEmpty(form, [
    'input[autocomplete="name" i]',
    'input[name="name" i]',
    'input[name="fullName" i]',
    'input[id="name" i]',
  ], profile.name);
  result.filledFields += await fillEmpty(form, [
    'input[autocomplete="email" i]',
    'input[name="email" i]',
    'input[type="email"]',
  ], profile.email);
  result.filledFields += await fillEmpty(form, [
    'input[autocomplete="tel" i]',
    'input[name="phone" i]',
    'input[type="tel"]',
  ], profile.phone);
  result.filledFields += await fillEmpty(form, ['input[name="location" i]'], profile.location);
  result.filledFields += await fillEmpty(form, [
    'textarea[name="coverLetter" i]',
    'textarea[name="cover_letter" i]',
    'textarea[id="coverLetter" i]',
  ], application.cover_letter);

  if (!await field.evaluate((input) => input.files.length)) {
    await field.setInputFiles(pdfPath, { timeout: 5000 });
    result.cvAttached = true;
  }
  // Note the remaining empty questions so saved answers can be suggested.
  session.questions = await collectQuestions(form).catch(() => []);
  return result;
}

const CONTACT_NAMES = /^(name|full_?name|first_?name|last_?name|email|e-?mail|phone|tel|location|city|cover_?letter|resume|cv)$/i;

async function collectQuestions(form) {
  return form.evaluate((element, contactPattern) => {
    const contact = new RegExp(contactPattern, 'i');
    const questions = [];
    let next = 0;
    for (const field of element.querySelectorAll('input, textarea, select')) {
      const type = (field.getAttribute('type') || field.tagName).toLowerCase();
      if (['hidden', 'file', 'password', 'submit', 'button', 'checkbox', 'radio', 'image', 'reset'].includes(type)) continue;
      if (field.disabled || field.readOnly || field.offsetParent === null) continue;
      if (field.value && field.tagName !== 'SELECT') continue;
      if (field.tagName === 'SELECT' && field.selectedIndex > 0) continue;
      if (contact.test(field.name || '') || contact.test(field.id || '')) continue;
      const labels = [...(field.labels || [])].map((label) => label.textContent).join(' ');
      const label = (labels || field.getAttribute('aria-label') || field.getAttribute('placeholder') || field.name || '').replace(/\s+/g, ' ').trim();
      if (!label) continue;
      const ref = String(next += 1);
      field.setAttribute('data-proofloop-field', ref);
      questions.push({
        ref, label: label.slice(0, 300), type: field.tagName === 'SELECT' ? 'select' : type,
        options: field.tagName === 'SELECT' ? [...field.options].slice(1).map((option) => option.textContent.trim()) : undefined,
      });
    }
    return questions;
  }, CONTACT_NAMES.source);
}

export function getQuestions(applicationId) {
  return sessions.get(applicationId)?.questions || [];
}

/** Fills one question the person confirmed, only if it is still empty. */
export async function fillAnswer(applicationId, ref, value) {
  const session = sessions.get(applicationId);
  if (!session || session.page.isClosed()) throw Object.assign(new Error('The Chrome tab for this application is closed. Select Assisted apply again.'), { status: 409 });
  const field = session.page.locator(`[data-proofloop-field="${String(ref).replace(/[^0-9]/g, '')}"]`);
  if (!await field.count()) throw Object.assign(new Error('That field is no longer on the page. The form may have changed.'), { status: 409 });
  const tag = await field.evaluate((element) => element.tagName);
  if (tag === 'SELECT') {
    await field.selectOption({ label: value });
  } else {
    if (await field.inputValue()) throw Object.assign(new Error('That field already has a value, so it was left as it is.'), { status: 409 });
    await field.fill(value);
  }
  await session.page.bringToFront().catch(() => {});
  session.questions = (session.questions || []).filter((question) => question.ref !== String(ref));
  return { filled: true };
}

export async function closeAssistedBrowser() {
  if (!contextPromise) return;
  const context = await contextPromise;
  contextPromise = undefined;
  sessions.clear();
  await context.close();
}

async function getBrowserContext(options) {
  if (!contextPromise) {
    contextPromise = chromium.launchPersistentContext(path.join(dataDirectory, 'chromium-profile'), {
      channel: process.env.PROOFLOOP_BROWSER_CHANNEL || 'chrome',
      headless: options.headless ?? false,
      viewport: null,
    }).catch((error) => {
      // A crash can leave the profile locked, or another ProofLoop may be using it.
      if (/ProcessSingleton|SingletonLock|profile.*in use|user data directory is already in use/i.test(error.message)) {
        throw new Error('The assisted Chrome profile is already in use. Close any Chrome window ProofLoop opened (or another running ProofLoop), then try again.');
      }
      if (/is not found at|Executable doesn't exist|distribution 'chrome' is not found/i.test(error.message)) {
        throw new Error('Google Chrome is not installed. Install it, or set PROOFLOOP_BROWSER_CHANNEL=chromium after installing Playwright Chromium.');
      }
      throw error;
    });
    contextPromise.then((context) => {
      context.setDefaultTimeout(5000);
      context.once('close', () => {
        contextPromise = undefined;
        sessions.clear();
      });
    }).catch(() => { contextPromise = undefined; });
  }
  return contextPromise;
}

// CAPTCHAs, bot checks and one-time codes always wait for the person.
const CODE_SELECTORS = ['input[autocomplete="one-time-code"]', 'input[name*="otp" i]', 'input[name*="verification_code" i]'];

async function detectChallenge(page) {
  if (await firstVisible(page, CAPTCHA_SELECTORS)) {
    const html = await page.content().catch(() => '');
    return classifyChallenge({ html, title: await page.title().catch(() => '') }) || { kind: 'generic', label: 'CAPTCHA' };
  }
  const title = await page.title().catch(() => '');
  const byTitle = classifyChallenge({ title });
  if (byTitle) return byTitle;
  if (await firstVisible(page, CODE_SELECTORS)) return { kind: 'code', label: 'sign-in code' };
  return null;
}

/**
 * If a CAPTCHA, bot check or sign-in code is showing, bring the tab forward
 * and wait (up to waitForHumanMs) for the person to deal with it. Returns
 * null once it is gone, or a pause result if it is still there.
 */
async function waitOutChallenge(page, options) {
  let challenge = await detectChallenge(page);
  if (!challenge) return null;
  const waitMs = options.waitForHumanMs ?? 0;
  if (waitMs > 0) {
    await page.bringToFront().catch(() => {});
    options.onChallenge?.(challenge);
    const deadline = Date.now() + waitMs;
    while (challenge && Date.now() < deadline) {
      await page.waitForTimeout(options.pollMs ?? 2000);
      if (page.isClosed()) return { paused: 'captcha', challenge: challenge.kind };
      challenge = await detectChallenge(page);
    }
    if (!challenge) {
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      return null;
    }
  }
  return { paused: challenge.kind === 'code' ? 'two-factor' : 'captcha', challenge: challenge.kind };
}

async function firstVisible(page, selectors) {
  const found = page.locator(selectors.join(','));
  for (let index = 0; index < await found.count(); index += 1) {
    if (await found.nth(index).isVisible()) return found.nth(index);
  }
  return null;
}

async function looksLikeSignUp(page) {
  const passwords = page.locator('input[type="password"]');
  let visible = 0;
  for (let index = 0; index < await passwords.count(); index += 1) if (await passwords.nth(index).isVisible()) visible += 1;
  if (visible > 1) return true;
  const field = await firstVisible(page, ['input[type="password"]']);
  if ((await field.getAttribute('autocomplete') || '').toLowerCase() === 'new-password') return true;
  const form = field.locator('xpath=ancestor::form[1]');
  const text = await (await form.count() ? form : page.locator('body')).innerText().catch(() => '');
  return /create (an |your )?account|sign up|register|confirm password|re-?enter password/i.test(text)
    && !/forgot (your )?password|sign in|log in/i.test(text);
}

const IDENTIFIER_SELECTORS = [
  'input[autocomplete="username" i]', 'input[autocomplete="email" i]', 'input[type="email"]',
  'input[name*="user" i]', 'input[name*="email" i]', 'input[name*="login" i]', 'input[id*="user" i]', 'input[id*="email" i]',
];

/**
 * The first step of a two-step sign-in: a form with one visible text field
 * (an email or username), no file uploads, and sign-in wording. Returns the
 * field and its Next button, or null.
 */
async function identifierStep(page) {
  const field = await firstVisible(page, IDENTIFIER_SELECTORS);
  if (!field || !await field.isEditable()) return null;
  const form = field.locator('xpath=ancestor::form[1]');
  if (!await form.count()) return null;
  const shape = await form.evaluate((element) => {
    const visible = (input) => input.offsetParent !== null || input.getClientRects().length > 0;
    const text = Array.from(element.querySelectorAll('input:not([type]), input[type="text"], input[type="email"], input[type="tel"], input[type="number"], textarea, select')).filter(visible);
    return { fields: text.length, files: element.querySelectorAll('input[type="file"]').length };
  });
  if (shape.fields !== 1 || shape.files) return null;
  const buttons = form.locator('button[type="submit"], input[type="submit"], button:not([type])');
  let next = null;
  let label = '';
  for (let index = 0; index < await buttons.count() && !next; index += 1) {
    const button = buttons.nth(index);
    if (!await button.isVisible()) continue;
    next = button;
    label = `${await button.innerText().catch(() => '')} ${await button.getAttribute('value') || ''}`;
  }
  if (!next || !/\b(next|continue|sign\s?in|log\s?in)\b/i.test(label)) return null;
  // Go by the step's own heading: "Sign in" pages often link to "Create an account".
  const heading = await form.evaluate((element) => (element.querySelector('h1, h2, legend') || document.querySelector('h1, h2'))?.textContent || '');
  if (/create (an |your )?account|sign up|register|join/i.test(heading)) return null;
  if (!/\b(sign|log)\s?(in|on)\b/i.test(`${heading} ${label} ${await page.title().catch(() => '')}`)) return null;
  return { field, next };
}

// After Next, wait for the password field (or a check) to appear.
async function waitForPasswordStep(page, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  await page.waitForLoadState('domcontentloaded', { timeout: timeoutMs }).catch(() => {});
  while (Date.now() < deadline) {
    if (page.isClosed()) return false;
    if (await firstVisible(page, ['input[type="password"]'])) return true;
    if (await detectChallenge(page)) return false;
    await page.waitForTimeout(250);
  }
  return false;
}

async function signIn(page, credential) {
  const password = await firstVisible(page, ['input[type="password"]']);
  const form = password.locator('xpath=ancestor::form[1]');
  const scope = await form.count() ? form : page.locator('body');
  const users = scope.locator(IDENTIFIER_SELECTORS.join(','));
  let user = null;
  for (let index = 0; index < await users.count(); index += 1) {
    const field = users.nth(index);
    if (await field.isVisible() && await field.isEditable()) { user = field; break; }
  }
  if (user && !await user.inputValue()) await user.fill(credential.username);
  await password.fill(credential.password);
  const submit = scope.locator('button[type="submit"], input[type="submit"], button:not([type])');
  let clicked = false;
  for (let index = 0; index < await submit.count() && !clicked; index += 1) {
    if (await submit.nth(index).isVisible()) { await submit.nth(index).click(); clicked = true; }
  }
  if (!clicked) await password.press('Enter');
  await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1500);
  return 'ok';
}

async function fillEmpty(form, selectors, value) {
  if (!value) return 0;
  const fields = form.locator(selectors.join(','));
  const editable = [];
  for (let index = 0; index < await fields.count(); index += 1) {
    const field = fields.nth(index);
    const type = await field.getAttribute('type');
    if (type && !['text', 'email', 'tel'].includes(type.toLowerCase())) continue;
    if (await field.isVisible() && await field.isEditable()) editable.push(field);
  }
  if (editable.length !== 1 || await editable[0].inputValue()) return 0;
  await editable[0].fill(value);
  return 1;
}
