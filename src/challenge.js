// Recognises CAPTCHAs and bot checks so ProofLoop can stop and hand over to
// the person. It never tries to solve or get around them.

const PAGE_MARKERS = [
  { kind: 'recaptcha', label: 'Google reCAPTCHA', pattern: /google\.com\/recaptcha|recaptcha\.net\/recaptcha|class=["'][^"']*g-recaptcha|grecaptcha\./i },
  { kind: 'hcaptcha', label: 'hCaptcha', pattern: /hcaptcha\.com\/1\/api|class=["'][^"']*h-captcha|newassets\.hcaptcha\.com/i },
  { kind: 'turnstile', label: 'Cloudflare Turnstile', pattern: /challenges\.cloudflare\.com\/turnstile|class=["'][^"']*cf-turnstile/i },
  { kind: 'cloudflare', label: 'Cloudflare bot check', pattern: /id=["']challenge-(?:running|stage|form)["']|\/cdn-cgi\/challenge-platform\/|cf-chl-/i },
  { kind: 'datadome', label: 'DataDome bot check', pattern: /captcha-delivery\.com|geo\.captcha-delivery|datadome/i },
  { kind: 'perimeterx', label: 'HUMAN (PerimeterX) bot check', pattern: /id=["']px-captcha["']|captcha\.px-cdn\.net|_pxCaptcha/i },
  { kind: 'arkose', label: 'Arkose Labs (FunCaptcha) check', pattern: /arkoselabs\.com|funcaptcha/i },
  { kind: 'geetest', label: 'GeeTest check', pattern: /geetest_|static\.geetest\.com/i },
  { kind: 'aws-waf', label: 'AWS WAF CAPTCHA', pattern: /awswaf|captcha\.awswaf\.com|aws-waf-token/i },
];
const TITLE_MARKERS = /^(just a moment|attention required|access denied|verify you are human|are you a robot|security check|one more step|please verify)/i;

export const CHALLENGE_SELECTORS = [
  'iframe[src*="recaptcha"]', 'iframe[title*="reCAPTCHA" i]', '.g-recaptcha',
  'iframe[src*="hcaptcha"]', '.h-captcha',
  'iframe[src*="challenges.cloudflare.com"]', '.cf-turnstile', '#challenge-running', '#challenge-stage', '#challenge-form',
  'iframe[src*="captcha-delivery.com"]', '#px-captcha', 'iframe[src*="arkoselabs"]', 'iframe[src*="funcaptcha"]',
  '.geetest_panel', '.geetest_holder', '#captcha-container', 'awswaf-captcha',
  '[data-sitekey]',
];

/** Returns { kind, label } for a CAPTCHA or bot-check page, or null. */
export function classifyChallenge({ html = '', title = '', headers = null, status = 200 } = {}) {
  const get = (name) => (headers && typeof headers.get === 'function' ? headers.get(name) : headers?.[name]) || '';
  if (/challenge/i.test(get('cf-mitigated'))) return { kind: 'cloudflare', label: 'Cloudflare bot check' };
  if (get('x-datadome') && [403, 429].includes(status)) return { kind: 'datadome', label: 'DataDome bot check' };
  if (/captcha/i.test(get('x-amzn-waf-action'))) return { kind: 'aws-waf', label: 'AWS WAF CAPTCHA' };
  const text = String(html).slice(0, 400000);
  for (const marker of PAGE_MARKERS) {
    if (marker.pattern.test(text)) return { kind: marker.kind, label: marker.label };
  }
  const pageTitle = title || text.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '';
  if (TITLE_MARKERS.test(pageTitle.trim()) && [403, 429, 503, 200].includes(status)) return { kind: 'generic', label: 'bot check page' };
  return null;
}

export class BotCheckError extends Error {
  constructor(url, challenge) {
    super(`${new URL(url).host} showed a ${challenge.label}. ProofLoop does not get around these checks; open the page yourself if you need it.`);
    this.name = 'BotCheckError';
    this.code = 'bot_check';
    this.challenge = challenge;
  }
}
