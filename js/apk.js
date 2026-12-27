/* ==========================================================================
   APK BUILD SECTION (Auto Workflow, Custom YAML File & Live Monitor)
   ========================================================================== */
import { API, state } from './state.js';
import { $, ICON, put, fmtSize, stepDur, encPath, cleanPath, utf8ToBase64, wSet, wClear } from './utils.js';
import { ghFetch } from './api.js';
import { toast } from './ui.js';
import { notify } from './notifications.js';
import { loadZip } from './intake.js';

export const DEFAULT_APK_PATH = '.github/workflows/android-build.yml';

export const DEFAULT_APK_YAML = `name: Universal Android Debug APK Build

on:
  push:
    branches: [ "main", "master" ]
  pull_request:
    branches: [ "main", "master" ]
  workflow_dispatch:

jobs:
  build:
    name: Test & Build Debug APK
    runs-on: ubuntu-latest

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Set up JDK 17
        uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: "17"

      - name: Auto-Detect SDK & Install Required Android Platform
        run: |
          SDK_MANAGER="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
          yes | "$SDK_MANAGER" --licenses > /dev/null 2>&1 || true

          GRADLE_FILE=""
          if [ -f "app/build.gradle.kts" ]; then
            GRADLE_FILE="app/build.gradle.kts"
          elif [ -f "app/build.gradle" ]; then
            GRADLE_FILE="app/build.gradle"
          fi

          COMPILE_SDK=""
          BUILD_TOOLS=""
          if [ -n "$GRADLE_FILE" ]; then
            COMPILE_SDK=$(grep -Eo 'compileSdk[[:space:]]*=?\\s*[0-9]+' "$GRADLE_FILE" | grep -Eo '[0-9]+' | head -n1 || true)
            BUILD_TOOLS=$(grep -Eo 'buildToolsVersion[[:space:]]*=?\\s*"[0-9.]+"' "$GRADLE_FILE" | grep -Eo '[0-9.]+' | head -n1 || true)
          fi

          COMPILE_SDK="\${COMPILE_SDK:-36}"
          PACKAGES="platforms;android-\${COMPILE_SDK}"
          if [ -n "$BUILD_TOOLS" ]; then
            PACKAGES="$PACKAGES build-tools;\${BUILD_TOOLS}"
          else
            PACKAGES="$PACKAGES build-tools;\${COMPILE_SDK}.0.0"
          fi

          echo "Installing Android SDK packages: $PACKAGES"
          "$SDK_MANAGER" $PACKAGES

      - name: Setup Gradle
        uses: gradle/actions/setup-gradle@v4

      - name: Grant execute permission for gradlew
        run: chmod +x ./gradlew

      - name: Run Unit Tests
        run: ./gradlew testDebugUnitTest --no-daemon --stacktrace

      - name: Build Debug APK
        run: ./gradlew assembleDebug --no-daemon --stacktrace

      - name: Flatten Debug APK Path
        run: |
          mkdir -p apk-output
          find . -path "*/build/outputs/apk/*debug/*.apk" -exec cp -f {} apk-output/ \\;

      - name: Upload Debug APK
        uses: actions/upload-artifact@v4
        with:
          name: \${{ github.event.repository.name }}-Debug-APK
          path: apk-output/*.apk
          if-no-files-found: error
`;

let apkMode = 'auto';
let apkPushing = false;
let onNeedConnect = () => {};

/* ----- Live Build Monitor State ----- */
let monRuns = [];
let monRunId = null;
let monRun = null;
let monJobs = [];
let monArtifact = null;
let monPollTimer = 0;
let monTickTimer = 0;
let monRepoKey = '';
let monCollapsed = false;
let awaitNewRunAfterPush = false;
let prePushRunId = null;
let refreshSeq = 0;
const monLogCache = new Map();
const watchedRunIds = new Set();
const AUTO_FAIL_KEY = 'ghUploaderAutoFailLogs';
const autoDownloadedFailRuns = new Set();
try {
  const saved = JSON.parse(sessionStorage.getItem(AUTO_FAIL_KEY) || '[]');
  if (Array.isArray(saved)) saved.forEach(id => autoDownloadedFailRuns.add(String(id)));
} catch (_) {}

function markFailAutoDownloaded(runId) {
  const key = String(runId);
  autoDownloadedFailRuns.add(key);
  try {
    sessionStorage.setItem(AUTO_FAIL_KEY, JSON.stringify([...autoDownloadedFailRuns].slice(-80)));
  } catch (_) {}
}

function getActionsUrl() {
  if (!state.username || !state.repo) return '#';
  return `https://github.com/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}/actions`;
}

function syncApkActionsLink() {
  const a = $('btnApkActionsTop');
  if (!a) return;
  const connected = !!(state.connected && state.username && state.repo);
  a.href = connected ? getActionsUrl() : '#';
  a.setAttribute('aria-disabled', String(!connected));
}

function setApkMode(mode) {
  if (mode !== 'file') mode = 'auto';
  apkMode = mode;
  document.querySelectorAll('#apkModes [data-apk-mode]').forEach(btn => {
    const on = btn.dataset.apkMode === mode;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  $('apkAutoPane').classList.toggle('hidden', mode !== 'auto');
  $('apkFilePane').classList.toggle('hidden', mode !== 'file');
  syncApkPushBtn();
}

function syncApkPushBtn() {
  const btn = $('btnApkPush');
  if (!btn) return;
  if (apkPushing) {
    btn.disabled = true;
    return;
  }
  if (apkMode === 'file') {
    btn.disabled = !$('apkFilePath').value.trim() || !$('apkFileBody').value.trim();
  } else {
    btn.disabled = false;
  }
}

async function pushSingleFile(repoBase, branch, path, contentText, commitMsg) {
  let existingSha = null;
  try {
    const existing = await ghFetch(`${repoBase}/contents/${encPath(path)}?ref=${encodeURIComponent(branch)}`);
    if (existing && existing.sha) existingSha = existing.sha;
  } catch (_) {}

  const payload = {
    message: commitMsg,
    content: utf8ToBase64(contentText),
    branch,
    ...(existingSha ? { sha: existingSha } : {})
  };

  try {
    return await ghFetch(`${repoBase}/contents/${encPath(path)}`, {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
  } catch (e) {
    if ((e.status === 404 || e.status === 422) && !existingSha) {
      delete payload.branch;
      return await ghFetch(`${repoBase}/contents/${encPath(path)}`, {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
    }
    throw e;
  }
}

/* ==========================================================================
   LIVE BUILD MONITOR HELPERS (Steps, Timer, APK Download, Log Download)
   ========================================================================== */
function stopApkMonitorTimers() {
  if (monPollTimer) {
    wClear(monPollTimer);
    monPollTimer = 0;
  }
  clearInterval(monTickTimer);
  monTickTimer = 0;
}

function resetApkMonitorState() {
  stopApkMonitorTimers();
  monRuns = [];
  monRunId = null;
  monRun = null;
  monJobs = [];
  monArtifact = null;
  monLogCache.clear();
  awaitNewRunAfterPush = false;
  prePushRunId = null;
}


function setApkBadge(kind, label) {
  const b = $('apkRunBadge');
  if (!b) return;
  b.className = 'pages-badge ' + kind;
  b.textContent = label;
}

function updateApkLiveTimers() {
  if (!monRun) return;
  const tEl = $('apkRunTimer');
  if (tEl) {
    const st = monRun.run_started_at || monRun.created_at;
    if (st) {
      const end = monRun.status === 'completed' ? (monRun.updated_at || st) : null;
      tEl.textContent = stepDur(st, end);
      tEl.classList.remove('hidden');
    } else {
      tEl.classList.add('hidden');
    }
  }
  const list = $('apkStepsList');
  if (list && monRun.status !== 'completed') {
    list.querySelectorAll('.mon-step.running [data-start]').forEach(el => {
      el.textContent = stepDur(el.dataset.start, null);
    });
  }
}

function renderApkSteps() {
  const box = $('apkStepsList');
  if (!box) return;
  box.textContent = '';

  if (!monJobs.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = monRun && monRun.status === 'queued'
      ? 'Waiting for a GitHub Actions runner…'
      : 'No build steps reported yet.';
    box.appendChild(empty);
    return;
  }

  for (const job of monJobs) {
    if (monJobs.length > 1) {
      const jHead = document.createElement('div');
      jHead.className = 'mon-sub';
      jHead.style.cssText = 'margin:6px 0 2px;font-weight:700;color:var(--t2)';
      jHead.textContent = job.name;
      box.appendChild(jHead);
    }
    const steps = job.steps || [];
    for (const s of steps) {
      const row = document.createElement('div');
      let cls = 'mon-step';
      let ic = 'i-circle';
      let icCls = '';
      if (s.status === 'completed') {
        if (s.conclusion === 'success') {
          cls += ' ok';
          ic = 'i-check';
        } else if (s.conclusion === 'skipped') {
          cls += ' skip';
          ic = 'i-circle';
        } else {
          cls += ' fail';
          ic = 'i-x';
        }
      } else if (s.status === 'in_progress') {
        cls += ' running';
        ic = 'i-spinner';
        icCls = 'spin';
      }
      row.className = cls;

      const icWrap = document.createElement('span');
      icWrap.className = 'mon-step-ic';
      icWrap.innerHTML = ICON(ic, icCls);

      const nm = document.createElement('span');
      nm.className = 'mon-step-name';
      nm.textContent = s.name;
      nm.title = s.name;

      const dur = document.createElement('span');
      dur.className = 'mon-step-dur';
      if (s.status === 'in_progress' && s.started_at) {
        dur.dataset.start = s.started_at;
        dur.textContent = stepDur(s.started_at, null);
      } else if (s.status === 'completed' && s.conclusion === 'skipped') {
        dur.textContent = 'skipped';
      } else if (s.started_at) {
        dur.textContent = stepDur(s.started_at, s.completed_at);
      }

      row.append(icWrap, nm, dur);
      box.appendChild(row);
    }
  }
}

function renderApkResult() {
  const okBox = $('apkSuccessBox');
  const failBox = $('apkFailBox');
  okBox.classList.add('hidden');
  failBox.classList.add('hidden');

  if (!monRun || monRun.status !== 'completed') return;

  if (monRun.conclusion === 'success') {
    okBox.classList.remove('hidden');
    $('btnApkOpenRun').href = monRun.html_url || '#';
    const dlBtn = $('btnApkDownload');
    if (monArtifact && !monArtifact.expired) {
      dlBtn.disabled = false;
      put('apkArtifactMeta', `${monArtifact.name} · ${fmtSize(monArtifact.size_in_bytes)}`);
    } else if (monArtifact && monArtifact.expired) {
      dlBtn.disabled = true;
      put('apkArtifactMeta', 'Artifact expired on GitHub');
    } else {
      dlBtn.disabled = true;
      put('apkArtifactMeta', 'No APK artifact found for this run');
    }
  } else {
    failBox.classList.remove('hidden');
    $('btnApkOpenFailRun').href = monRun.html_url || '#';
    let failStep = '';
    for (const j of monJobs) {
      const bad = (j.steps || []).find(s => s.conclusion === 'failure' || s.conclusion === 'timed_out');
      if (bad) { failStep = bad.name; break; }
    }
    put(
      'apkFailMeta',
      failStep
        ? `Failed at step: “${failStep}”`
        : `Run finished with status: ${monRun.conclusion || 'failure'}`
    );
  }
}

function renderApkMonitor() {
  const card = $('apkMonitorCard');
  if (!card) return;
  const connected = !!(state.connected && state.token && state.username && state.repo);
  if (!connected || !monRuns.length || !monRun) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');

  const st = monRun.status;
  const conc = monRun.conclusion;
  if (st !== 'completed') {
    setApkBadge('warn', st === 'queued' ? 'Queued' : 'Building…');
  } else if (conc === 'success') {
    setApkBadge('ok', 'Success');
  } else if (conc === 'cancelled') {
    setApkBadge('idle', 'Cancelled');
  } else {
    setApkBadge('err', 'Failed');
  }

  $('apkRunSummary').classList.remove('hidden');
  put('apkRunTitle', `${monRun.name || 'Workflow'} · #${monRun.run_number || ''}`);
  put('apkRunSub', `${monRun.head_branch || state.branch} · ${(monRun.head_sha || '').slice(0, 7)} · ${monRun.event || 'push'}`);

  const pickWrap = $('apkRunPickWrap');
  const sel = $('apkRunSelect');
  if (monRuns.length > 1) {
    pickWrap.classList.remove('hidden');
    sel.textContent = '';
    for (const r of monRuns) {
      const tag = r.status !== 'completed' ? 'running' : (r.conclusion || 'done');
      sel.appendChild(new Option(`#${r.run_number} ${r.name || 'Run'} (${tag})`, String(r.id)));
    }
    sel.value = String(monRun.id);
  } else {
    pickWrap.classList.add('hidden');
  }

  renderApkSteps();
  renderApkResult();
  updateApkLiveTimers();
}

async function fetchRunDetails(repoBase, runId) {
  const [runData, jobsData] = await Promise.all([
    ghFetch(`${repoBase}/actions/runs/${runId}`),
    ghFetch(`${repoBase}/actions/runs/${runId}/jobs`)
  ]);
  monRun = runData;
  monJobs = (jobsData && jobsData.jobs) || [];
  monArtifact = null;

  if (monRun.status === 'completed' && monRun.conclusion === 'success') {
    try {
      const artData = await ghFetch(`${repoBase}/actions/runs/${runId}/artifacts`);
      const arts = ((artData && artData.artifacts) || []).filter(a => !/^github-pages$/i.test(a.name));
      monArtifact = arts.find(a => /apk/i.test(a.name)) || arts[0] || null;
    } catch (_) {}
  }
}

let apkRefreshing = false;
export async function refreshApkMonitor(opts = {}) {
  const connected = !!(state.connected && state.token && state.username && state.repo);
  const manual = !!opts.manual;
  const rBtns = [$('btnApkRefreshTop'), $('btnApkRefresh')].filter(Boolean);
  syncApkActionsLink();

  if (!connected) {
    resetApkMonitorState();
    monRepoKey = '';
    if ($('apkMonitorCard')) $('apkMonitorCard').classList.add('hidden');
    if (manual) toast('Connect to GitHub and select a repository first.', 'warn');
    return;
  }

  if (apkRefreshing && !manual) return;
  const seq = ++refreshSeq;
  apkRefreshing = true;
  if (manual) {
    rBtns.forEach(b => {
      b.disabled = true;
      const ic = b.querySelector('.ic');
      if (ic) ic.classList.add('spin');
    });
    monLogCache.clear();
  }

  const repoKey = `${state.username}/${state.repo}`;
  if (repoKey !== monRepoKey) {
    monRepoKey = repoKey;
    resetApkMonitorState();
  }

  const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
  try {
    const data = await ghFetch(`${repoBase}/actions/runs?per_page=20`);
    if (seq !== refreshSeq) return;
    monRuns = ((data && data.workflow_runs) || []).filter(r => {
      const p = (r.path || '').toLowerCase();
      const n = (r.name || '').toLowerCase();
      return !p.includes('pages-build-deployment') && n !== 'pages-build-deployment' && !p.startsWith('dynamic/pages/');
    });
    if (!monRuns.length) {
      stopApkMonitorTimers();
      renderApkMonitor();
      if (manual) toast('Refreshed — no workflow runs found yet.', 'info');
      return;
    }
    if (opts.pickLatest || !monRunId || !monRuns.some(r => r.id === monRunId)) {
      monRunId = monRuns[0].id;
    }
    await fetchRunDetails(repoBase, monRunId);
    if (seq !== refreshSeq) return;
    renderApkMonitor();

    // Track active builds (or newly pushed run) so failure triggers warning + auto log download
    if (monRun) {
      const runKey = String(monRun.id);
      if (monRun.status !== 'completed') {
        watchedRunIds.add(runKey);
        awaitNewRunAfterPush = false;
      } else if (awaitNewRunAfterPush && monRuns[0] && monRuns[0].id === monRun.id && monRun.id !== prePushRunId) {
        watchedRunIds.add(runKey);
        awaitNewRunAfterPush = false;
        prePushRunId = null;
      }

      const isFailed = monRun.status === 'completed' &&
        monRun.conclusion !== 'success' &&
        monRun.conclusion !== 'cancelled';

      if (isFailed && watchedRunIds.has(runKey) && !autoDownloadedFailRuns.has(runKey)) {
        markFailAutoDownloaded(runKey);
        await handleApkBuildFailure(monRun, monJobs);
      }
    }

    stopApkMonitorTimers();
    if (monRun && monRun.status !== 'completed') {
      monTickTimer = setInterval(updateApkLiveTimers, 1000);
      // Use Web Worker timer so polling keeps running smoothly in the background / other tabs
      monPollTimer = wSet(() => {
        if (state.connected && state.token && state.username && state.repo) {
          refreshApkMonitor();
        }
      }, 3000);
    }
    if (manual && monRun) {
      const stLabel = monRun.status !== 'completed'
        ? (monRun.status === 'queued' ? 'Queued' : 'Building…')
        : (monRun.conclusion || 'done');
      toast(`Build #${monRun.run_number || ''} refreshed (${stLabel})`);
    }
  } catch (e) {
    stopApkMonitorTimers();
    renderApkMonitor();
    if (manual) toast((e && e.message) || 'Could not refresh build status.', 'err');
  } finally {
    if (seq === refreshSeq) {
      apkRefreshing = false;
      rBtns.forEach(b => {
        b.disabled = false;
        const ic = b.querySelector('.ic');
        if (ic) ic.classList.remove('spin');
      });
    }
  }
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function fetchAuthBlob(url) {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${state.token}`,
      Accept: 'application/vnd.github+json'
    },
    cache: 'no-store'
  });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  return await res.blob();
}

async function downloadApkArtifact() {
  if (!monArtifact || !state.token) return;
  const btn = $('btnApkDownload');
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `${ICON('i-spinner', 'spin')}<span>Downloading…</span>`;
  try {
    const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
    const zipBlob = await fetchAuthBlob(`${repoBase}/actions/artifacts/${monArtifact.id}/zip`);
    try {
      const JSZip = await loadZip();
      const zip = await JSZip.loadAsync(zipBlob);
      const apkEntry = Object.values(zip.files).find(f => !f.dir && /\.apk$/i.test(f.name));
      if (apkEntry) {
        const apkBlob = await apkEntry.async('blob');
        const fname = apkEntry.name.split('/').pop() || `${state.repo}-debug.apk`;
        triggerBlobDownload(apkBlob, fname);
        toast(`Downloaded ${fname}`);
        return;
      }
    } catch (_) {
      /* fallback to downloading the artifact zip */
    }
    triggerBlobDownload(zipBlob, `${monArtifact.name || 'debug-apk'}.zip`);
    toast(`Downloaded ${monArtifact.name}.zip`);
  } catch (e) {
    toast(e.message || 'Could not download APK artifact.', 'err');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

function syncApkCollapse() {
  const body = $('apkMonitorBody');
  const btn = $('btnApkCollapse');
  const head = $('apkMonitorCard') && $('apkMonitorCard').querySelector('.mon-head');
  if (!body || !btn) return;
  body.classList.toggle('hidden', monCollapsed);
  btn.setAttribute('aria-expanded', String(!monCollapsed));
  btn.setAttribute('aria-label', monCollapsed ? 'Show build details' : 'Hide build details');
  if (head) head.classList.toggle('is-collapsed', monCollapsed);
}

async function getRawJobLogText() {
  if (!monRun) return null;
  const targetJob = monJobs.find(j => j.conclusion === 'failure' || j.conclusion === 'timed_out') || monJobs[0];
  if (!targetJob) return null;
  if (monLogCache.has(targetJob.id)) return monLogCache.get(targetJob.id);

  const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
  const res = await fetch(`${repoBase}/actions/jobs/${targetJob.id}/logs`, {
    headers: {
      Authorization: `Bearer ${state.token}`,
      Accept: 'application/vnd.github+json'
    },
    cache: 'no-store'
  });
  if (!res.ok) throw new Error(`Could not fetch raw log (${res.status})`);
  const raw = await res.text();
  monLogCache.set(targetJob.id, raw);
  return raw;
}

async function downloadBuildLog(btn, opts = {}) {
  const silent = !!opts.silent;
  if (!monRun || !state.token) return false;
  const orig = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `${ICON('i-spinner', 'spin')}<span>Downloading…</span>`;
  }
  try {
    const txt = await getRawJobLogText();
    if (txt !== null) {
      const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
      const fname = `${state.repo}-raw-log-#${monRun.run_number || monRun.id}.txt`;
      triggerBlobDownload(blob, fname);
      if (!silent) toast(`Downloaded ${fname}`);
      return fname;
    }
    const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
    const zipBlob = await fetchAuthBlob(`${repoBase}/actions/runs/${monRun.id}/logs`);
    const fname = `${state.repo}-raw-logs-#${monRun.run_number || monRun.id}.zip`;
    triggerBlobDownload(zipBlob, fname);
    if (!silent) toast(`Downloaded ${fname}`);
    return fname;
  } catch (e) {
    if (!silent) toast(e.message || 'Could not download raw log.', 'err');
    return false;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = orig;
    }
  }
}

async function handleApkBuildFailure(run, jobs) {
  let failStep = '';
  for (const j of (jobs || [])) {
    const bad = (j.steps || []).find(s => s.conclusion === 'failure' || s.conclusion === 'timed_out');
    if (bad) { failStep = bad.name; break; }
  }
  const runLabel = `#${run.run_number || run.id}`;
  const reason = failStep ? `Failed at “${failStep}”` : `Status: ${run.conclusion || 'failure'}`;

  // 1. In-app warning notification
  toast(`⚠ APK Build ${runLabel} failed (${reason}). Downloading raw log…`, 'warn', {
    action: run.html_url
      ? { label: 'Open Actions', fn: () => window.open(run.html_url, '_blank', 'noopener,noreferrer') }
      : undefined
  });

  // 2. Background browser/system notification
  notify(
    `APK Build Failed (${runLabel})`,
    `${state.repo} · ${reason}. Raw log is downloading automatically.`,
    `gh-apk-fail-${run.id}`
  );

  // 3. Automatic raw log download
  const savedName = await downloadBuildLog(null, { silent: true });
  if (savedName) {
    put('apkFailMeta', `${reason} · Auto-downloaded ${savedName}`);
    toast(`Raw log saved: ${savedName}`, 'ok');
  } else {
    put('apkFailMeta', `${reason} · Auto-download blocked; tap Download Raw Log.`);
  }
}

/* ----- Push Action ----- */
async function runApkPush() {
  if (apkPushing) return;
  if (!state.connected || !state.token || !state.repo) {
    toast('Connect to GitHub and select a repository first.', 'warn');
    onNeedConnect();
    return;
  }

  const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
  const branch = state.branch || 'main';
  const actionsUrl = `https://github.com/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}/actions`;

  apkPushing = true;
  syncApkPushBtn();
  const btn = $('btnApkPush');
  const origHtml = btn.innerHTML;
  btn.innerHTML = `${ICON('i-spinner', 'spin')}<span>Pushing to repo…</span>`;

  let pushed = false;
  try {
    if (apkMode === 'auto') {
      toast('Creating APK build workflow…', 'info', { sticky: true });
      await pushSingleFile(
        repoBase,
        branch,
        DEFAULT_APK_PATH,
        DEFAULT_APK_YAML,
        'Add Universal Android Debug APK Build workflow via GitHub Uploader'
      );
      pushed = true;
      toast('APK workflow pushed! Monitoring build…', 'ok', {
        action: { label: 'Open Actions', fn: () => window.open(actionsUrl, '_blank', 'noopener,noreferrer') }
      });
    } else if (apkMode === 'file') {
      const rawPath = $('apkFilePath').value.trim();
      const c = cleanPath(rawPath);
      if (c.err) {
        toast('File path ' + c.err + '.', 'err');
        return;
      }
      const body = $('apkFileBody').value;
      if (!body.trim()) {
        toast('Paste or write the YAML/file content first.', 'err');
        return;
      }
      toast(`Pushing ${c.path}…`, 'info', { sticky: true });
      await pushSingleFile(
        repoBase,
        branch,
        c.path,
        body,
        `Add ${c.path} via GitHub Uploader`
      );
      pushed = true;
      toast(`${c.path} pushed to ${state.repo}!`, 'ok', {
        action: { label: 'Open Actions', fn: () => window.open(actionsUrl, '_blank', 'noopener,noreferrer') }
      });
    }
  } catch (e) {
    const msg = e && e.status === 403
      ? 'Permission denied — ensure your GitHub token has both "repo" and "workflow" scopes.'
      : (e && e.message) || 'Push failed.';
    toast(msg, 'err');
  } finally {
    apkPushing = false;
    btn.innerHTML = origHtml;
    syncApkPushBtn();
  }

  if (pushed) {
    prePushRunId = (monRuns[0] && monRuns[0].id) || null;
    awaitNewRunAfterPush = true;
    wSet(() => refreshApkMonitor({ pickLatest: true }), 1800);
  }
}

let onPagesEnter = () => {};
export function switchWorkspaceView(view) {
  if (view === 'upload') view = 'home';
  const isHome = view === 'home';
  const isApk = view === 'apk';
  const isPages = view === 'pages';

  $('viewHome').classList.toggle('hidden', !isHome);
  $('viewApk').classList.toggle('hidden', !isApk);
  $('viewPages').classList.toggle('hidden', !isPages);

  document.querySelectorAll('#bottomNav [data-nav]').forEach(b => {
    const on = b.dataset.nav === view;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  if ($('bar')) {
    $('bar').classList.toggle('hidden', !isHome);
  }
  if (isApk) {
    syncApkActionsLink();
    refreshApkMonitor();
  } else if (!monRun || monRun.status === 'completed') {
    stopApkMonitorTimers();
  }

  if (isPages) onPagesEnter();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

export function initApk({ openConnect, onEnterPages } = {}) {
  if (openConnect) onNeedConnect = openConnect;
  if (onEnterPages) onPagesEnter = onEnterPages;

  $('apkFilePath').value = DEFAULT_APK_PATH;
  $('apkFileBody').value = DEFAULT_APK_YAML;

  document.querySelectorAll('#bottomNav [data-nav]').forEach(btn => {
    btn.addEventListener('click', () => switchWorkspaceView(btn.dataset.nav));
  });

  document.querySelectorAll('#apkModes [data-apk-mode]').forEach(btn => {
    btn.addEventListener('click', () => setApkMode(btn.dataset.apkMode));
  });

  $('apkFilePath').addEventListener('input', syncApkPushBtn);
  $('apkFileBody').addEventListener('input', syncApkPushBtn);

  $('btnApkClearFile').addEventListener('click', () => {
    $('apkFilePath').value = '';
    $('apkFileBody').value = '';
    syncApkPushBtn();
    toast('Cleared');
  });

  $('btnApkPaste').addEventListener('click', async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (txt) {
        $('apkFileBody').value = txt;
        syncApkPushBtn();
        toast('Pasted from clipboard');
      }
    } catch (_) {
      toast('Clipboard permission denied — paste manually into the box.', 'warn');
    }
  });

  $('btnApkDefault').addEventListener('click', () => {
    $('apkFilePath').value = DEFAULT_APK_PATH;
    $('apkFileBody').value = DEFAULT_APK_YAML;
    syncApkPushBtn();
    toast('Default Android APK YAML loaded');
  });

  $('btnApkPush').addEventListener('click', runApkPush);

  /* Top Header Actions & Reload Buttons */
  const actTop = $('btnApkActionsTop');
  if (actTop) {
    actTop.addEventListener('click', e => {
      if (!state.connected || !state.username || !state.repo) {
        e.preventDefault();
        toast('Connect to GitHub and select a repository first.', 'warn');
        onNeedConnect();
        return;
      }
      actTop.href = getActionsUrl();
    });
  }
  const refTop = $('btnApkRefreshTop');
  if (refTop) {
    refTop.addEventListener('click', () => refreshApkMonitor({ manual: true, pickLatest: true }));
  }

  /* Live Monitor Listeners */
  $('btnApkRefresh').addEventListener('click', () => refreshApkMonitor({ manual: true, pickLatest: true }));
  $('apkRunSelect').addEventListener('change', e => {
    const id = Number(e.target.value);
    if (id && id !== monRunId) {
      monRunId = id;
      refreshApkMonitor();
    }
  });
  $('btnApkCollapse').addEventListener('click', () => {
    monCollapsed = !monCollapsed;
    syncApkCollapse();
  });
  $('btnApkDownload').addEventListener('click', downloadApkArtifact);
  $('btnApkDownloadLog').addEventListener('click', e => downloadBuildLog(e.currentTarget));
  $('btnApkDownloadRawOk').addEventListener('click', e => downloadBuildLog(e.currentTarget));

  window.addEventListener('gh:repo-changed', () => {
    syncApkActionsLink();
    const nextKey = (state.connected && state.username && state.repo) ? `${state.username}/${state.repo}` : '';
    if (nextKey !== monRepoKey) {
      monRepoKey = nextKey;
      resetApkMonitorState();
      if ($('apkMonitorCard')) $('apkMonitorCard').classList.add('hidden');
    }
    if (!$('viewApk').classList.contains('hidden')) refreshApkMonitor({ pickLatest: true });
  });
  syncApkActionsLink();
  setApkMode('auto');
}
