import { $, agentBadge, api, confirmModal, esc, fmtTime } from './util.js';
import { SETTINGS_PAGES } from './settingsCatalog.js';
import { pageRow, settingsSection, switchControl } from './settingsUi.js';

const sizeText = (bytes) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pageLinks = Object.entries(SETTINGS_PAGES)
  .map(([page, { title }]) => [page, `Settings → ${title}`])
  .sort((a, b) => b[1].length - a[1].length);

function restoreInstruction(text) {
  const link = pageLinks.find(([, label]) => text.includes(label));
  if (!link) return esc(text);
  const [page, label] = link;
  return esc(text).replace(esc(label), `<a href="#/settings/${page}">${esc(label)}</a>`);
}

/** What a restore did, in plain words (the report of POST /api/backup/import). */
function restoreReportHtml(r) {
  const from = `${r.from.made_by === 'web' ? 'the web version' : 'the app on a computer'}${r.from.app_version ? `, version ${esc(r.from.app_version)}` : ''}${r.from.created_at ? `, ${esc(fmtTime(r.from.created_at))}` : ''}`;
  const parts = [`<p class="field-msg ${r.imported.length ? 'ok' : ''}">${r.imported.length ? `✓ ${plural(r.imported.length, 'project')} restored` : 'No projects were added'} from the backup (made by ${from}).</p>`];
  if (r.imported.length) {
    parts.push(`<h3>Restored</h3><ul class="plain">${r.imported.map((p) => `<li><a href="#/project/${p.id}">${esc(p.name)}</a> ${agentBadge(p.agent)}
      <div class="muted small">${p.number_note ? esc(p.number_note) : `Number ${p.id}, as before.`} Memory: ${plural(p.memory_entries, 'entry', 'entries')}.${p.files == null ? '' : ` Files: ${p.files}.`} Folder: <span class="mono">${esc(p.folder)}</span></div></li>`).join('')}</ul>`);
  }
  if (r.skipped.length) {
    parts.push(`<h3>Skipped</h3><ul class="plain">${r.skipped.map((p) => `<li><b>${esc(p.name)}</b>${p.old_id ? ` <span class="muted small">(number ${p.old_id})</span>` : ''}<div class="muted small">${esc(p.reason)}</div></li>`).join('')}</ul>`);
  }
  parts.push(r.settings_changed.length
    ? `<h3>Settings changed</h3><ul class="plain">${r.settings_changed.map((s) => `<li>${esc(s.label)}: ${esc(s.from)} → <b>${esc(s.to)}</b></li>`).join('')}</ul>`
    : '<p class="muted small">The settings here were already the same as in the backup.</p>');
  if (r.problems.length) parts.push(`<h3>Problems</h3><ul class="plain">${r.problems.map((t) => `<li class="field-msg bad">${esc(t)}</li>`).join('')}</ul>`);
  if (r.set_again.length) parts.push(`<div class="hint-box" style="margin-top:14px"><b>Set these up again here:</b><ul>${r.set_again.map((t) => `<li>${restoreInstruction(t)}</li>`).join('')}</ul></div>`);
  return parts.join('');
}

/** The project files a backup leaves out (another program has them open, or they are links), in plain words. */
function leftOutText(leftOut) {
  if (!leftOut.length) return '';
  const count = leftOut.reduce((sum, p) => sum + p.count, 0);
  const names = leftOut.map((p) => `"${p.project}": ${p.files.join(', ')}${p.count > p.files.length ? ', …' : ''}`).join('; ');
  return ` Left out: ${plural(count, 'file')} that another program has open, or that ${count === 1 ? 'is a link' : 'are links'}: ${names}. Links never come along; for a file that is open, close that program and download the backup again.`;
}

export function wireBackup(root, { serverMode, browseFolder, refresh, refreshSidebar }) {
  const find = (selector) => $(selector, root);
  const folderInput = find('#restore-folder');
  const browse = find('#restore-browse');
  const download = find('#backup-download');
  const button = find('#restore-start');
  const out = find('#restore-report');
  const fileInput = find('#restore-file');
  const msg = find('#backup-msg');
  if (folderInput) {
    browse.onclick = () => browseFolder(folderInput, browse);
    api('GET', '/api/backup/info').then((info) => {
      if (info.projects_folder && !folderInput.value) folderInput.value = info.projects_folder;
    }).catch(() => {});
  }
  download.addEventListener('click', async () => {
    const withFiles = find('#backup-files').checked;
    msg.className = 'field-msg';
    msg.textContent = withFiles ? 'Counting the project files…' : '';
    let info;
    download.disabled = true;
    try {
      info = await api('GET', `/api/backup/info?files=${withFiles ? 1 : 0}`);
    } catch (err) {
      msg.className = 'field-msg bad';
      msg.textContent = err.message;
      return;
    } finally {
      download.disabled = false;
    }
    if (withFiles && (info.too_large || info.too_many || info.busy.length)) {
      msg.className = 'field-msg bad';
      msg.textContent = info.too_large
        ? `The project files are ${sizeText(info.file_bytes)} together, more than a backup can hold (${sizeText(info.limit_bytes)}). Download the backup without project files, and copy the large project folders separately.`
        : info.too_many
          ? `The projects hold ${info.file_count} files together, more than a backup can hold (${info.max_files} files). Download the backup without project files, and copy the project folders with many files separately.`
          : `An agent is working on ${info.busy.join(', ')} right now, so its files are changing. Wait until it has finished (or stop it), then download the backup with project files.`;
      return;
    }
    // The browser saves the file and stays on this page.
    const link = document.createElement('a');
    link.href = `/api/backup?files=${withFiles ? 1 : 0}`;
    link.download = '';
    document.body.append(link);
    link.click();
    link.remove();
    msg.className = 'field-msg ok';
    msg.textContent = `✓ The backup is being downloaded: ${plural(info.projects, 'project')}, ${withFiles ? `with ${plural(info.file_count, 'project file')} (${sizeText(info.file_bytes)})` : 'without project files'}. Keep it private: the project files and the memory may hold things only you should see.${leftOutText(info.files_left_out ?? [])}`;
  });
  button.addEventListener('click', async () => {
    const file = fileInput.files[0];
    if (!file) {
      out.innerHTML = '<p class="field-msg bad">Choose the backup file first (a ZIP file made with "Download backup").</p>';
      return;
    }
    const folder = serverMode ? '' : folderInput.value.trim();
    const ok = await confirmModal(
      'Restore from this backup?',
      `<b>${esc(file.name)}</b> (${sizeText(file.size)}): the projects that are not here yet are added, with their schedules switched off. Projects with the same name as one here are skipped. The settings in the backup replace the ones here.${folder ? `<br/><br/>The project folders go into <span class="mono">${esc(folder)}</span>.` : ''}`,
      'Restore',
      false
    );
    if (!ok) return;
    button.disabled = true;
    out.innerHTML = `<p class="field-msg">Restoring the backup (${sizeText(file.size)})… This can take a while for a large backup.</p>`;
    let r;
    try {
      r = await api('POST', `/api/backup/import${folder ? `?folder=${encodeURIComponent(folder)}` : ''}`, file);
    } catch (err) {
      out.innerHTML = `<p class="field-msg bad">${esc(uploadProblem(err))}</p>`;
      return;
    } finally {
      button.disabled = false;
    }
    refreshSidebar().catch(() => {});
    if (r.settings_changed.length) refresh();
    out.innerHTML = restoreReportHtml(r);
    fileInput.value = '';
  });
}

/** A restore that got no answer from the app itself (the upload was cut off on the way), in plain words. */
function uploadProblem(err) {
  const again = 'Try again: projects that came through already are skipped, never added twice.';
  if (err instanceof TypeError) return `The connection was lost before the restore had finished. ${again}`;
  const status = Number(err.message.match(/^Request failed \((\d+)\)$/)?.[1]);
  if (status === 413) return 'The web server in front of the app does not let a file this large through. Ask its administrator to allow large uploads for restoring a backup (deploy/HANDOVER.md, section 9).';
  if ([408, 502, 504].includes(status)) return `The upload took too long, or was cut off on the way. ${again} A backup without project files is much smaller.`;
  return err.message;
}

export function backupSettingsHtml({ serverMode }) {
  const backUp = pageRow('backup', 'backup-files', {
    labelFor: 'backup-files',
    control: switchControl('id="backup-files" aria-describedby="setting-backup-files-description"', false),
  }) + pageRow('backup', 'download', {
    control: '<button class="primary" type="button" id="backup-download">Download backup</button>',
    detail: '<div class="field-msg" id="backup-msg" role="status"></div>',
  });
  const folder = serverMode ? '' : pageRow('backup', 'restore-folder', {
    labelFor: 'restore-folder',
    control: '<div class="setting-actions"><input type="text" id="restore-folder"><button type="button" id="restore-browse">Browse…</button></div>',
  });
  const restore = pageRow('backup', 'restore', {
    control: '<div class="setting-actions"><input aria-label="Backup ZIP file" type="file" id="restore-file" accept=".zip,application/zip"><button type="button" id="restore-start">Restore</button></div>',
    detail: '<div id="restore-report" aria-live="polite"></div>',
  });
  return `<div id="backup">
    ${settingsSection('Back up', backUp, 'Your keys, password, agent sign-ins, run history and conversations stay in this copy of the app.')}
    ${settingsSection('Restore', folder + restore, 'Restored projects keep their old numbers when available and start with schedules off. Projects with an existing name are skipped. The settings from the backup replace the ones here.')}
  </div>`;
}
