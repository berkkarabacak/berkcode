// Drives the Google Flow website (https://flow.google.com) the way a person would: it clicks the page's own
// buttons in a normal Chrome window where the owner signed in himself. It never calls Google's internal
// addresses to make pictures, never hides that it is a program, and stops and reports whenever Flow asks
// for something (a sign-in, a check, terms, credits).
//
// Everything here depends on how the Flow page looks today. When Google changes the page, a step fails with
// "Flow page changed: ..." and the helper sends a report (screenshot + page text), so the step can be fixed here.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DriverError } from './errors.mjs';

export const DRIVER_VERSION = 3;

const HOME = 'https://flow.google.com/';
const PROJECT_NAME = 'Subcrew helper';
const PROJECT_URL = /^https:\/\/flow\.google\.com\/project\/[0-9a-f-]{36}/;
// A signed-out browser is sent to Flow's public welcome page.
const WELCOME_URL = /^https:\/\/flow\.google\.com\/about(\/|$|[?#])/;
const RATIOS = ['8:1', '4:1', '21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16', '1:4', '1:8'];
const DEFAULT_MODEL = 'Nano Banana 3';

// What Flow says, sorted into what Subcrew should do. Checked in this order.
const LIMIT = /daily limit|limit reached|reached (your|the) |quota|too many|rate limit|try again (later|tomorrow|in \d)|out of generations/i;
const REFUSED = /polic|violat|safety|unsafe|harmful|prohibited|blocked|not allowed|can.t (make|create|generate|help)|couldn.t generate|unable to generate|sensitive|minor/i;
const OWNER = /unusual activity|suspicious|verify (it|that|you)|captcha|robot|sign in|signed out|terms of service|not enough credits|out of credits|buy credits|subscription required/i;
const FAILED = /fail|error|went wrong|couldn.t|could not|unable|try again|oops/i;

// The one notice the helper may agree to, and only when the owner switched that on in Subcrew. It is matched
// against the exact wording the owner approved; any other wording goes to the owner instead.
const RIGHTS_NOTICE = /^Rights to use this \w+ Make sure you have the necessary rights to any content or files that you upload\b.*\bProhibited Use Policy\. ?Cancel I agree$/i;
const MONEY_OR_TERMS = /terms of service|privacy policy|billing|subscription|payment|charge|credit|purchase|upgrade/i;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// A short, uneven pause between actions: a person does not click at machine speed.
const pause = (min = 350, max = 900) => sleep(min + Math.floor(Math.random() * (max - min)));
const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const squash = text => String(text ?? '').replace(/\s+/g, ' ').trim();
const word = text => new RegExp(`(^|\\s)${escapeRegex(text)}(\\s|$)`);

function changed(what) {
  return new DriverError('error', `Flow page changed: ${what}`);
}

function classify(text, fallback = 'error') {
  const message = squash(text).slice(0, 400);
  if (LIMIT.test(message)) return new DriverError('limit', message);
  if (REFUSED.test(message)) return new DriverError('refused', message);
  if (OWNER.test(message)) return new DriverError('needs_owner', message);
  return new DriverError(fallback, message || 'Flow did not make the picture.');
}

function isRightsNotice(text) {
  const plain = squash(text).replace(/[\u2018\u2019]/g, "'");
  return plain.length < 600 && RIGHTS_NOTICE.test(plain) && !MONEY_OR_TERMS.test(plain);
}

async function visible(locator, timeout = 0) {
  try {
    if (timeout) await locator.first().waitFor({ state: 'visible', timeout });
    return await locator.first().isVisible();
  } catch {
    return false;
  }
}

async function need(locator, what, timeout = 15_000) {
  if (!(await visible(locator, timeout))) throw changed(`could not find ${what}`);
  return locator.first();
}

/** One clock for a whole picture, so slow steps cannot add up past the helper's limit. */
function clock(totalMs) {
  const end = Date.now() + totalMs;
  const left = () => end - Date.now();
  return {
    left,
    /** At most `ms`, never more than what is left. */
    upTo: ms => Math.max(1_000, Math.min(ms, left())),
    need(ms, what) {
      if (left() < ms) throw new DriverError('error', `Flow was too slow: no time left to ${what}.`);
    },
  };
}

// ---------- state kept between pictures ----------

async function readState(ctx) {
  try {
    return JSON.parse(await fs.readFile(path.join(ctx.dataDir, 'flow-state.json'), 'utf8'));
  } catch {
    return {};
  }
}

async function writeState(ctx, state) {
  await fs.mkdir(ctx.dataDir, { recursive: true });
  const uploads = Object.entries(state.uploads ?? {});
  if (uploads.length > 400) state.uploads = Object.fromEntries(uploads.slice(-300));
  const file = path.join(ctx.dataDir, 'flow-state.json');
  await fs.writeFile(`${file}.new`, JSON.stringify(state, null, 2), { mode: 0o600 });
  await fs.rename(`${file}.new`, file);
}

// ---------- is the page usable? ----------

const accountButton = page => page.locator('[aria-label^="Google Account:"]');
const startButton = page => page.locator('button[aria-label="Start generation"]');
const settingsButton = page => page.locator('button[aria-label="Settings trigger"]');
const libraryButton = page => page.locator('button[aria-label="Add ingredients to the prompt box"]');
const librarySearch = page => page.getByRole('textbox', { name: 'Search assets' });
// Only the ones in the prompt box: finished pictures in the list show their references with the same button.
const chips = page => page.locator('flow-prompt-box button[aria-label="Ingredient"]');
const editor = page => page.locator('.ProseMirror[contenteditable="true"]');
const settingsPanel = page => page.locator('.cdk-overlay-pane').filter({ hasText: /Generating will use/i });

/** Things only the owner can answer. Returns {state, note}, or null when nothing is in the way. */
async function blocker(page) {
  if (/^https:\/\/accounts\.google\.com\//.test(page.url())) return { state: 'needs_sign_in', note: 'Google asks to sign in.' };
  const found = await page.evaluate(() => {
    const text = el => el.innerText.replace(/\s+/g, ' ').trim();
    const dialogs = [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(d => d.getClientRects().length).map(text);
    const frames = [...document.querySelectorAll('iframe')].filter(f => {
      // Flow always carries reCAPTCHA's hidden badge (size=invisible). Only a check a person can see counts.
      if (!/captcha/i.test(f.src) || /[?&]size=invisible/.test(f.src)) return false;
      const r = f.getBoundingClientRect();
      const shown = f.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? true;
      return shown && r.width > 100 && r.height > 50 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    }).length;
    return { dialogs, frames };
  }).catch(() => ({ dialogs: [], frames: 0 }));
  if (found.frames) return { state: 'needs_owner', note: 'Flow shows a "prove you are human" check. Solve it in the helper browser.' };
  for (const text of found.dialogs) {
    if (isRightsNotice(text)) continue; // handled where pictures are uploaded
    if (/unusual activity|suspicious|verify (it|that|you)|not a robot|captcha/i.test(text)) return { state: 'needs_owner', note: `Flow asks to check the account: ${text.slice(0, 200)}` };
    if (/terms of service|privacy policy|i agree|accept/i.test(text)) return { state: 'needs_owner', note: `Flow shows a notice to accept: ${text.slice(0, 200)}` };
  }
  return null;
}

/** Closes "what's new" tours. They only ever get "Skip", never an agreement. */
async function skipTours(page) {
  for (let i = 0; i < 3; i++) {
    const skip = page.getByRole('button', { name: 'Skip', exact: true });
    if (!(await visible(skip))) return;
    await skip.first().click().catch(() => {});
    await pause();
  }
}

/** Waits until Flow shows who is signed in, or its welcome page for a signed-out browser. */
async function whoIsThere(page, timeout) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (/^https:\/\/accounts\.google\.com\//.test(page.url()) || WELCOME_URL.test(page.url())) return 'nobody';
    if (await visible(accountButton(page))) return 'owner';
    await sleep(400);
  }
  return 'unknown';
}

export async function check(page, ctx) {
  const signedOut = { state: 'needs_sign_in', note: 'Nobody is signed in to Google in the helper browser.' };
  try {
    if (!/^https:\/\/flow\.google\.com\//.test(page.url()) || WELCOME_URL.test(page.url())) {
      await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    }
    const blocked = await blocker(page);
    if (blocked) return blocked;
    // Answer fast when nobody is signed in: the owner must sign in in the plain window, never in this one.
    const first = await whoIsThere(page, 12_000);
    if (first === 'owner') return { state: 'ready' };
    if (first === 'nobody') return signedOut;
    // One fresh look at the home page before deciding.
    await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    const again = await blocker(page);
    if (again) return again;
    return (await whoIsThere(page, 15_000)) === 'owner' ? { state: 'ready' } : signedOut;
  } catch (err) {
    ctx?.log?.(`Could not open Flow: ${err.message}`);
    return { state: 'needs_owner', note: `Could not open Flow: ${squash(err.message).slice(0, 200)}` };
  }
}

// ---------- the project the helper works in ----------

async function openProject(page, ctx, time) {
  const state = await readState(ctx);
  if (state.projectUrl && PROJECT_URL.test(state.projectUrl)) {
    await page.goto(state.projectUrl, { waitUntil: 'domcontentloaded', timeout: time.upTo(45_000) });
    if (await visible(startButton(page), time.upTo(25_000))) return state;
    ctx.log('The saved Flow project did not open. Looking for it again.');
  }
  time.need(120_000, 'open a Flow project');
  await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await need(accountButton(page), 'the signed-in account button', 20_000);
  await skipTours(page);
  await (await need(page.getByRole('tab', { name: /Projects/ }), 'the Projects tab')).click();
  await pause();
  const existing = page.locator(`a[aria-label="Open project: ${PROJECT_NAME}"]`);
  const reused = await visible(existing, 8_000);
  if (reused) {
    await existing.first().click();
  } else {
    await (await need(page.getByRole('button', { name: /New project/ }), 'the New project button')).click();
  }
  await page.waitForURL(PROJECT_URL, { timeout: 30_000 }).catch(() => { throw changed('a project did not open'); });
  if (!(await visible(startButton(page), 25_000))) throw changed('the project has no prompt box');
  const projectUrl = page.url().match(PROJECT_URL)[0];
  if (!reused) {
    // A new project: give it a name the owner recognises. Failing to rename is harmless.
    try {
      const title = page.getByRole('textbox', { name: 'Editable text' });
      if (await visible(title, 3_000)) {
        await title.first().fill(PROJECT_NAME);
        await title.first().press('Enter');
      }
    } catch { /* the name is only cosmetic */ }
  }
  const next = { ...state, projectUrl, uploads: state.projectUrl === projectUrl ? state.uploads ?? {} : {} };
  await writeState(ctx, next);
  ctx.log('Using the Flow project "Subcrew helper".');
  return next;
}

// ---------- the prompt box ----------

async function agentOff(page) {
  const agent = page.locator('button[aria-label="Flow Agent"]');
  if (!(await visible(agent, 2_000))) return; // older prompt box without the Agent switch
  if ((await agent.first().getAttribute('aria-pressed')) === 'true') {
    await agent.first().click();
    await pause();
    if ((await agent.first().getAttribute('aria-pressed')) === 'true') throw changed('the Flow Agent switch stayed on');
  }
}

async function emptyComposer(page) {
  const clear = page.locator('button[aria-label="Clear prompt"]');
  for (let i = 0; i < 2; i++) {
    const text = squash(await editor(page).first().innerText().catch(() => ''));
    if (!text && !(await chips(page).count())) return;
    if (!(await visible(clear))) break;
    await clear.first().click();
    await pause();
  }
  if (await chips(page).count()) throw changed('old reference pictures stayed in the prompt box');
}

async function openSettings(page) {
  await (await need(settingsButton(page), 'the settings button of the prompt box')).click();
  const panel = settingsPanel(page);
  await need(panel, 'the settings panel', 8_000);
  return panel;
}

async function closeSettings(page, panel) {
  for (let i = 0; i < 3 && await visible(panel); i++) {
    await page.keyboard.press('Escape');
    await pause();
  }
  if (await visible(panel)) throw changed('the settings panel did not close');
}

/** The price Flow shows, read twice so a number that is still changing is not trusted. */
async function readCredits(panel) {
  const read = async () => /Generating will use\s+([\d,.]+)\s+credits?/i.exec(squash(await panel.first().innerText()))?.[1];
  let last = await read();
  for (let i = 0; i < 4; i++) {
    await sleep(500);
    const now = await read();
    if (now === last) return now;
    last = now;
  }
  return undefined;
}

function mustBeFree(credits) {
  if (credits === undefined) throw changed('the settings panel does not say what the picture costs');
  if (Number(credits.replace(/[,.]/g, '')) !== 0) {
    throw new DriverError('needs_owner', `Flow wants ${credits} credits for this picture. The helper only makes pictures that cost 0 credits.`);
  }
}

async function isOn(radio) {
  return (await radio.first().getAttribute('aria-checked').catch(() => null)) === 'true';
}

async function choose(page, panel, { ratio, model }) {
  const image = panel.getByRole('radio', { name: /Image\s*$/ });
  await need(image, 'the Image / Video choice', 8_000);
  if (!(await isOn(image))) {
    await image.first().click();
    await pause();
    if (!(await isOn(image))) throw changed('picture mode did not switch on');
  }

  const aspect = await need(panel.locator('button[aria-label^="Aspect ratio:"]'), 'the picture shape button', 8_000);
  if ((await aspect.getAttribute('aria-label')) !== `Aspect ratio: ${ratio}`) {
    await aspect.click();
    await pause();
    let item = page.getByRole('menuitem', { name: word(ratio) });
    if (!(await visible(item, 3_000))) item = page.locator('.cdk-overlay-pane').last().getByText(ratio, { exact: true });
    await (await need(item, `the shape ${ratio}`, 3_000)).click();
    await pause();
    if ((await aspect.getAttribute('aria-label')) !== `Aspect ratio: ${ratio}`) throw changed(`the shape did not change to ${ratio}`);
  }

  const family = await need(panel.locator('button[aria-label="Select model family"]'), 'the model button', 8_000);
  // The button shows an emoji, the model name and an arrow icon; compare the name alone.
  const holds = async () => squash((await family.innerText()).replace(/arrow_drop_down/g, ' ').replace(/[^\x20-\x7E]/g, ' ')) === model;
  if (!(await holds())) {
    await family.click();
    await pause();
    const item = page.getByRole('menuitem', { name: new RegExp(`(^|\\s)${escapeRegex(model)}\\s*$`) });
    if (!(await visible(item, 3_000))) {
      await page.keyboard.press('Escape');
      await closeSettings(page, panel).catch(() => {});
      throw new DriverError('needs_owner', `Flow does not offer the model "${model}". Choose another one in Subcrew's Picture jobs settings.`);
    }
    await item.first().click();
    await pause();
    if (!(await holds())) throw changed(`the model did not change to ${model}`);
  }

  // Some models have one size only, so "1k" may be missing. One picture at a time is a must.
  const size = panel.getByRole('radio', { name: '1k', exact: true });
  if (await visible(size, 1_500) && !(await isOn(size))) {
    await size.first().click();
    await pause();
  }
  const one = await need(panel.getByRole('radio', { name: 'x1', exact: true }), 'the "x1" choice', 8_000);
  if (!(await isOn(one))) {
    await one.click();
    await pause();
    if (!(await isOn(one))) throw changed('the number of pictures did not change to one');
  }
}

/** Picture mode, shape, model, one picture, and proof that it costs no credits. */
async function settings(page, wanted) {
  const panel = await openSettings(page);
  await choose(page, panel, wanted);
  const credits = await readCredits(panel);
  await closeSettings(page, panel);
  mustBeFree(credits);
}

/** The last look before Start, with the references and the text already in the box. */
async function confirmFree(page, model) {
  const panel = await openSettings(page);
  const picture = await isOn(panel.getByRole('radio', { name: /Image\s*$/ }));
  const single = await isOn(panel.getByRole('radio', { name: 'x1', exact: true }));
  const credits = await readCredits(panel);
  await closeSettings(page, panel);
  if (!picture) throw changed('the prompt box left picture mode');
  if (!single) throw changed('the prompt box no longer makes one picture');
  mustBeFree(credits);
  const pill = squash(await settingsButton(page).first().innerText());
  if (/video/i.test(pill) || !word(model).test(pill) || !/(^|\s)x1(\s|$)/.test(pill)) throw changed(`the prompt box shows "${pill}" before starting`);
}

// ---------- reference pictures ----------

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function agreeToRights(page, ctx) {
  const dialog = page.getByRole('dialog').filter({ hasText: /Rights to use this/i });
  if (!(await visible(dialog, 6_000))) return;
  const text = squash(await dialog.first().innerText());
  const cancel = () => dialog.getByRole('button', { name: 'Cancel', exact: true }).first().click().catch(() => {});
  if (!isRightsNotice(text)) {
    await cancel();
    throw new DriverError('needs_owner', `Flow shows an upload notice the helper does not know: ${text.slice(0, 300)}`);
  }
  if (!ctx.acceptUploadRights) {
    await cancel();
    throw new DriverError('needs_owner', 'Flow asks to confirm the rights to the uploaded reference picture. Switch on "Agree to Flow\'s upload notice" in Subcrew (Settings, Picture jobs) to let the helper agree for you.');
  }
  await pause();
  await dialog.getByRole('button', { name: 'I agree', exact: true }).first().click();
  await dialog.first().waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
}

async function pickAsset(page, name, timeout, added) {
  if (!(await visible(librarySearch(page), 3_000))) return false;
  await librarySearch(page).first().fill(name);
  const option = page.getByRole('listbox', { name: 'Asset list' }).getByRole('option').filter({ hasText: name });
  if (!(await visible(option, timeout))) return false;
  await option.first().click();
  // Flow either adds the picture right away or shows it first with an "Add to prompt" button.
  const button = page.getByRole('button', { name: 'Add to prompt', exact: true });
  const until = Date.now() + 6_000;
  while (Date.now() < until) {
    await pause();
    if (await added()) return true;
    if (await visible(button)) {
      await button.first().click();
      return true;
    }
  }
  throw changed('a library picture could not be added to the prompt box');
}

async function uploadFailure(page) {
  const texts = await page.evaluate(() => [...document.querySelectorAll('[role=alert],.mat-mdc-snack-bar-container')]
    .map(el => el.innerText.replace(/\s+/g, ' ').trim()).filter(Boolean)).catch(() => []);
  return texts.find(text => FAILED.test(text) || REFUSED.test(text) || LIMIT.test(text)) ?? null;
}

async function addReference(page, reference, index, state, ctx, time) {
  time.need(150_000, 'add the reference pictures and make the picture');
  const bytes = await fs.readFile(reference.path);
  const hash = sha256(bytes);
  const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[reference.mediaType] ?? 'png';
  const name = `subcrew-${hash.slice(0, 16)}`;
  const before = await chips(page).count();
  const added = async () => (await chips(page).count()) > before;

  await (await need(libraryButton(page), 'the add-reference button')).click();
  await need(page.getByRole('button', { name: /Upload media/ }), 'the Upload media button', 8_000);
  await pause();

  // A picture uploaded to this project before is taken from its library instead of being sent again.
  let uploadedNow = false;
  if (!(state.uploads?.[hash] && await pickAsset(page, name, 5_000, added))) {
    const folder = path.join(ctx.dataDir, 'uploads');
    await fs.mkdir(folder, { recursive: true });
    const file = path.join(folder, `${name}.${extension}`);
    await fs.writeFile(file, bytes, { mode: 0o600 });
    try {
      const waiting = page.waitForEvent('filechooser', { timeout: 15_000 });
      waiting.catch(() => {}); // a failed click below must not leave this rejection unhandled
      await page.getByRole('button', { name: /Upload media/ }).first().click();
      const chooser = await waiting.catch(() => { throw changed('the Upload media button did not ask for a file'); });
      await chooser.setFiles({ name: path.basename(file), mimeType: reference.mediaType, buffer: bytes });
      await agreeToRights(page, ctx);
      uploadedNow = true;
      // Flow either puts the upload straight into the prompt box or lists it in the library first.
      const until = Date.now() + time.upTo(60_000);
      let closedFor = 0;
      let reopened = 0;
      while (Date.now() < until && !(await added())) {
        const failure = await uploadFailure(page);
        if (failure) throw classify(`Flow could not take the reference picture: ${failure}`);
        if (await visible(librarySearch(page))) {
          closedFor = 0;
          if (await pickAsset(page, name, 1_500, added)) break;
        } else if (++closedFor >= 3 && reopened < 2) {
          // The upload closed the library without adding the picture: open it again and pick the upload.
          reopened++;
          closedFor = 0;
          await libraryButton(page).first().click().catch(() => {});
        }
        await sleep(1_000);
      }
    } finally {
      await fs.rm(file, { force: true });
    }
  }

  const until = Date.now() + time.upTo(15_000);
  while (Date.now() < until && !(await added())) await sleep(500);
  if (!(await added())) throw changed(`reference picture ${index + 1} did not appear in the prompt box`);
  if (uploadedNow) {
    state.uploads = { ...state.uploads, [hash]: { name, at: new Date().toISOString() } };
    await writeState(ctx, state);
  }
  if (await visible(librarySearch(page))) await page.keyboard.press('Escape');
  await pause();
}

// ---------- making the picture ----------

async function typePrompt(page, prompt) {
  const box = await need(editor(page), 'the prompt box');
  const wanted = squash(prompt);
  await box.click();
  const focused = await box.evaluate(el => el === document.activeElement || el.contains(document.activeElement));
  if (!focused) throw changed('the prompt box did not take the keyboard');
  await page.keyboard.insertText(wanted);
  await pause();
  const typed = squash(await box.innerText());
  if (Math.abs(typed.length - wanted.length) > 2 || typed.slice(0, 40) !== wanted.slice(0, 40)) {
    throw changed(`the prompt box holds ${typed.length} characters instead of ${wanted.length}`);
  }
}

function look(page) {
  return page.evaluate(() => {
    const text = el => el.innerText.replace(/\s+/g, ' ').trim();
    return {
      media: [...document.querySelectorAll('img[data-media-id]')].map(img => ({ id: img.dataset.mediaId, src: img.currentSrc || img.src, loaded: img.complete && img.naturalWidth > 0 })),
      waiting: [...document.querySelectorAll('flow-grid-tile-container')].filter(tile => !tile.querySelector('img[data-media-id]')).map(text).filter(Boolean),
      notices: [...document.querySelectorAll('[role=alert],.mat-mdc-snack-bar-container')].map(text).filter(Boolean),
    };
  });
}

async function waitForPicture(page, known, timeoutMs, ctx) {
  const deadline = Date.now() + timeoutMs;
  let stuckText = '';
  let stuckSince = 0;
  let lastProgress = '';
  while (Date.now() < deadline) {
    await sleep(1_000);
    const blocked = await blocker(page);
    if (blocked) throw new DriverError('needs_owner', blocked.note);
    const now = await look(page).catch(() => null);
    if (!now) continue; // the page was busy; look again
    const fresh = now.media.find(item => !known.has(item.id));
    if (fresh?.loaded) return fresh;
    const notice = now.notices.find(text => LIMIT.test(text) || REFUSED.test(text) || OWNER.test(text) || FAILED.test(text));
    if (notice && !fresh) throw classify(notice);
    // A tile without a picture is the one being made. "Queued" and "12%" mean it is still working.
    const tile = now.waiting[0] ?? '';
    const working = /queued|\d{1,3}\s?%|generating|starting|pending|uploading/i.test(tile);
    const progress = /\d{1,3}\s?%/.exec(tile)?.[0] ?? (working ? 'queued' : '');
    if (progress && progress !== lastProgress) {
      lastProgress = progress;
      ctx.log(`Flow is working: ${progress}`);
    }
    if (tile && !working) {
      if (tile !== stuckText) { stuckText = tile; stuckSince = Date.now(); }
      if (Date.now() - stuckSince > 6_000 && (FAILED.test(tile) || REFUSED.test(tile) || LIMIT.test(tile) || OWNER.test(tile))) throw classify(tile);
    } else {
      stuckText = '';
    }
  }
  throw new DriverError('error', `Flow did not finish the picture in ${Math.round(timeoutMs / 1000)} seconds.`);
}

function mediaTypeOf(bytes) {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length > 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** Flow's own Download button, "Original size". The file lands in the helper's folder, not in Downloads. */
async function downloadOriginal(page, projectUrl, mediaId, ctx, time) {
  // In the owner's everyday Chrome this would redirect his own downloads too.
  if (ctx.sharedBrowser) throw new Error('not used in a shared browser');
  const folder = path.join(ctx.dataDir, 'downloads');
  await fs.rm(folder, { recursive: true, force: true });
  await fs.mkdir(folder, { recursive: true });
  const session = await page.context().browser().newBrowserCDPSession();
  try {
    await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: folder, eventsEnabled: true });
    await page.goto(`${projectUrl}/edit/${mediaId}`, { waitUntil: 'domcontentloaded', timeout: time.upTo(30_000) });
    await (await need(page.locator('button[aria-label="Download media"]'), 'the Download button', time.upTo(20_000))).click();
    await pause();
    await (await need(page.getByRole('menuitem', { name: /Original size/i }), 'the "Original size" download', 5_000)).click();
    const until = Date.now() + time.upTo(40_000);
    while (Date.now() < until) {
      await sleep(500);
      const files = (await fs.readdir(folder)).filter(name => !/\.(crdownload|tmp)$/i.test(name));
      if (!files.length) continue;
      const file = path.join(folder, files[0]);
      const size = (await fs.stat(file)).size;
      await sleep(400);
      if (size > 0 && size === (await fs.stat(file)).size) return await fs.readFile(file);
    }
    throw new Error('the download did not arrive');
  } finally {
    await session.send('Browser.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
    await session.detach().catch(() => {});
    await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

/** Second way: the same picture address the page shows, at full size. Smaller file, same picture. */
async function fetchFullSize(page, src) {
  // Flow's own picture addresses end in a size ("=s512-rw"); "=s0" is the full size. Other addresses stay as they are.
  const full = /^https:\/\/flow\.google\.com\/asb\/[^?#]+=[a-z0-9-]+$/i.test(src) ? src.replace(/=[a-z0-9-]+$/i, '=s0') : src;
  const base64 = await page.evaluate(async address => {
    const response = await fetch(address, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }, full);
  return Buffer.from(base64, 'base64');
}

export async function generate(page, task, context) {
  const ctx = { ...context, acceptUploadRights: task.acceptUploadRights === true };
  const time = clock((task.timeoutMs ?? 300_000) - 10_000);
  const ratio = task.aspectRatio || '1:1';
  const model = task.model || DEFAULT_MODEL;
  if (!RATIOS.includes(ratio)) throw new DriverError('error', `Flow has no picture shape ${ratio}. It has: ${RATIOS.join(', ')}.`);
  if (!squash(task.prompt)) throw new DriverError('error', 'The picture has no description.');

  const state = await openProject(page, ctx, time);
  const projectUrl = state.projectUrl;
  await skipTours(page);
  const blocked = await blocker(page);
  if (blocked) throw new DriverError('needs_owner', blocked.note);

  await agentOff(page);
  await need(settingsButton(page), 'the settings button of the prompt box');
  await emptyComposer(page);
  await settings(page, { ratio, model });

  const references = task.references ?? [];
  for (let i = 0; i < references.length; i++) await addReference(page, references[i], i, state, ctx, time);
  if ((await chips(page).count()) !== references.length) throw changed('the prompt box holds a different number of reference pictures than asked');

  await typePrompt(page, task.prompt);
  // Checked again with everything in the box: references or a page reset must not change the price or the mode.
  await confirmFree(page, model);
  const start = await need(startButton(page), 'the Start button');
  const until = Date.now() + 8_000;
  while (Date.now() < until && !(await start.isEnabled())) await sleep(300);
  if (!(await start.isEnabled())) throw changed('the Start button stayed off');

  time.need(100_000, 'make and save the picture');
  const known = new Set((await look(page)).media.map(item => item.id));
  await pause();
  await start.click();
  ctx.log('Asked Flow for the picture.');
  // Keep time for saving the picture afterwards.
  const picture = await waitForPicture(page, known, Math.max(40_000, Math.min(150_000, time.left() - 45_000)), ctx);

  let bytes = null;
  try {
    bytes = await downloadOriginal(page, projectUrl, picture.id, ctx, time);
  } catch (err) {
    ctx.log(`Flow's Download button did not work (${squash(err.message).slice(0, 120)}); taking the picture from the page instead.`);
  }
  if (!bytes || !mediaTypeOf(bytes)) {
    try {
      bytes = await fetchFullSize(page, picture.src);
    } catch (err) {
      throw new DriverError('error', `Flow made the picture, but it could not be saved: ${squash(err.message).slice(0, 200)}`);
    }
  }
  const mediaType = mediaTypeOf(bytes);
  if (!mediaType || bytes.length < 5_000) throw new DriverError('error', 'Flow made the picture, but the saved file is not a picture.');
  await page.goto(projectUrl, { waitUntil: 'domcontentloaded', timeout: time.upTo(20_000) }).catch(() => {});
  return { bytes, mediaType };
}

export async function diagnose(page) {
  const out = { url: '', title: '', text: '', screenshot: null };
  try { out.url = page.url().replace(/[?#].*$/, ''); } catch { /* closed page */ }
  try { out.title = await page.title(); } catch { /* closed page */ }
  try {
    out.text = await page.evaluate(() => {
      const clean = el => el.innerText.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      const part = (name, selector) => [...document.querySelectorAll(selector)].map(clean).filter(Boolean).map(text => `[${name}] ${text}`);
      const controls = [...document.querySelectorAll('button,[role=tab],[role=radio],[role=menuitem],[role=textbox]')]
        .filter(el => el.getClientRects().length)
        .map(el => `${el.getAttribute('role') || el.tagName.toLowerCase()}: ${(el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60)}`)
        .filter(line => !/Google Account:/.test(line));
      return [...part('dialog', '[role=dialog],[role=alertdialog]'), ...part('notice', '[role=alert],.mat-mdc-snack-bar-container'), '[page]', clean(document.body), '[controls]', ...controls].join('\n').slice(0, 20_000);
    });
  } catch { /* no page text */ }
  try { out.screenshot = await page.screenshot({ type: 'png', timeout: 15_000 }); } catch { /* no screenshot */ }
  return out;
}
