import { apiInfo } from './pictureOpenAi.js';
import { mountWorkers } from './flowApi.js';
import express from 'express';
import { hideAgentLinkKey } from './redact.js';
import { imageVersion, requireBrowser, requireOwner } from './auth.js';
import { hasWriteScope } from './oauthStore.js';
import { capabilities, chooseProvider, flowInfo } from './pictureProviders.js';
import { cancelJob, retryJob, wakePictures } from './pictureQueue.js';
import {
  byClient, changes, createJob, deleteReference, digest, existing, frameOf, invalid, jobView, MAX_REFERENCE, normalize,
  problem, readFile, recentJobs, reference, requireJob, requireOn, storedOutputPath, TYPES, upload,
} from './pictureStore.js';

const base = '/api/v1/images';
const send = (res, body, status = 200) => res.status(status).json({ ...imageVersion, ...body });
const empty = res => res.status(204).end();

function waitForChange(id, seconds, res) {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      changes.off(id, finish);
      res.off('close', finish);
      resolve();
    };
    const timer = setTimeout(finish, seconds * 1000);
    changes.once(id, finish);
    res.once('close', finish);
  });
}
async function status(req, res) {
  const { wait_seconds = '0', client_job_id } = req.query;
  if (typeof wait_seconds !== 'string' || !/^\d+$/.test(wait_seconds) || Number(wait_seconds) > 60) invalid('wait_seconds');
  if (!req.params.id && (typeof client_job_id !== 'string' || !client_job_id)) invalid('client_job_id');
  const job = requireJob(req.params.id ?? byClient(client_job_id)?.job_id ?? '');
  if (Number(wait_seconds) && !job.finished_at) await waitForChange(job.job_id, Number(wait_seconds), res);
  if (!res.destroyed) {
    requireOn();
    send(res, jobView(requireJob(job.job_id)));
  }
}

async function submit(req, res) {
  const request = normalize(req.body);
  let job = existing(request);
  if (!job) {
    // A paid request never needs to start Codex, even to probe its login.
    const paid = apiInfo(request.aspect_ratio);
    const providers = request.provider === 'google' ? [flowInfo()]
      : request.provider === 'openai_api' || paid.available ? [paid] : (await capabilities(request.aspect_ratio)).providers;
    // A concurrent submission may have committed while we checked the subscription.
    requireOn();
    job = existing(request);
    if (!job) {
      const provider = chooseProvider(request.provider, providers, request.allow_browser);
      const queued = createJob(request, provider, providers.find(p => p.id === provider)?.via);
      send(res, queued, 202);
      wakePictures();
      return;
    }
  }
  send(res, jobView(job));
}

export function mountPictureApi(app) {
  // Browser controls remain available to the owner even after the public switch is turned off.
  const settings = '/api/settings/picture-jobs';
  app.use(settings, requireBrowser, requireOwner);
  app.get(settings + '/api-status', (req, res) => res.json(apiInfo()));
  app.get(settings, (req, res) => res.json(recentJobs()));
  app.post(settings + '/:id/cancel', async (req, res) => { await cancelJob(req.params.id); empty(res); });
  app.delete(settings + '/:id', async (req, res) => { await cancelJob(req.params.id, true); empty(res); });

  app.use(base, (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-API-Version': imageVersion.api_version });
    if (!req.accessToken && !req.oauthGrant && req.session?.role !== 'owner') problem(403, 'forbidden', 'Only Owners can use picture jobs.');
    const workers = /^\/workers(?:\/|$)/i.test(req.path);
    if ((workers || req.method !== 'GET') && req.oauthGrant && !hasWriteScope(req.oauthGrant.scope)) {
      problem(403, 'read_only', 'This connection can only view picture jobs.');
    }
    if (!workers && (req.method !== 'GET' || !/^\/capabilities\/?$/i.test(req.path))) requireOn();
    next();
  });
  mountWorkers(app, base + '/workers', send);
  app.get(base + '/capabilities', async (req, res) => send(res, await capabilities()));
  app.post(base + '/references', (req, res, next) => {
    req.pictureType = req.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (!Object.hasOwn(TYPES, req.pictureType)) {
      problem(415, 'unsupported_type', 'Send a PNG, JPEG or WebP image.');
    }
    next();
  }, express.raw({ type: () => true, inflate: false, limit: MAX_REFERENCE }), (req, res) => {
    requireOn();
    const result = upload(req.body, req.pictureType);
    send(res, result.body, result.status);
  });
  app.get(base + '/references/:id', (req, res) => send(res, reference(req.params.id)));
  app.delete(base + '/references/:id', (req, res) => { deleteReference(req.params.id); empty(res); });

  app.post(base + '/jobs', express.json({ limit: '1mb', reviver: hideAgentLinkKey }), submit);
  app.get(base + '/jobs', status);
  app.get(base + '/jobs/:id', status);
  app.get(base + '/jobs/:id/frames/:frame', (req, res) => {
    const job = requireJob(req.params.id);
    const frame = frameOf(job.job_id, req.params.frame);
    const data = frame?.status === 'done' && readFile(storedOutputPath(frame));
    if (!data || digest(data) !== frame.sha256) problem(404, 'frame_not_ready', 'This frame is not ready.');
    res.set({ 'Content-Type': frame.media_type, ETag: `"${frame.sha256}"`, 'Cache-Control': 'private, max-age=3600' }).send(data);
  });
  app.post(base + '/jobs/:id/cancel', async (req, res) => {
    await cancelJob(req.params.id);
    send(res, jobView(requireJob(req.params.id)));
  });
  app.post(base + '/jobs/:id/retry', (req, res) => {
    retryJob(req.params.id);
    send(res, jobView(requireJob(req.params.id)));
  });
  app.delete(base + '/jobs/:id', async (req, res) => { await cancelJob(req.params.id, true); empty(res); });
  app.use(base, (req, res) => send(res, { error: 'not_found', message: 'Unknown picture route.' }, 404));
  app.use(base, (err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.error) return send(res, { error: err.error, message: err.message, ...err.details }, err.status);
    if (err.status === 413) return send(res, { error: 'too_large', message: 'The request is too large.' }, 413);
    if (err.status < 500) return send(res, { error: 'invalid_request', field: 'body', message: 'Check the request body.' }, err.status);
    send(res, { error: 'internal_error', message: 'Could not complete the picture request.' }, 500);
  });
}
