(function () {
  const vscode = acquireVsCodeApi();

  const el = {
    operationBadge: document.getElementById('operationBadge'),
    countBadge: document.getElementById('countBadge'),
    refreshBtn: document.getElementById('refreshBtn'),
    closeBtn: document.getElementById('closeBtn'),
    repoTabs: document.getElementById('repoTabs'),
    subtitleBar: document.getElementById('subtitleBar'),
    subtitleText: document.getElementById('subtitleText'),
    infoBanner: document.getElementById('infoBanner'),
    errorBanner: document.getElementById('errorBanner'),
    conflictList: document.getElementById('conflictList'),
    resolvedState: document.getElementById('resolvedState'),
    resolvedTitle: document.getElementById('resolvedTitle'),
    resolvedSub: document.getElementById('resolvedSub'),
    noConflictState: document.getElementById('noConflictState'),
    acceptYoursBtn: document.getElementById('acceptYoursBtn'),
    acceptTheirsBtn: document.getElementById('acceptTheirsBtn'),
    mergeBtn: document.getElementById('mergeBtn'),
    openFileBtn: document.getElementById('openFileBtn'),
    externalMergeBtn: document.getElementById('externalMergeBtn'),
    abortBtn: document.getElementById('abortBtn'),
    continueBtn: document.getElementById('continueBtn'),
    footerCloseBtn: document.getElementById('footerCloseBtn'),
    loadingOverlay: document.getElementById('loadingOverlay'),
    loadingMessage: document.getElementById('loadingMessage'),
  };

  let state = {
    repos: [],
    selectedRepoRoot: undefined,
    busy: false,
    infoMessage: undefined,
    errorMessage: undefined,
  };

  /** @type {Set<string>} */
  let selectedPaths = new Set();
  let anchorIndex = -1;

  function activeRepo() {
    if (!state.repos.length) {
      return undefined;
    }
    return (
      state.repos.find(
        (r) =>
          state.selectedRepoRoot &&
          r.repoRoot.replace(/\\/g, '/').toLowerCase() ===
            state.selectedRepoRoot.replace(/\\/g, '/').toLowerCase()
      ) || state.repos[0]
    );
  }

  function splitPath(relPath) {
    const norm = relPath.replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/');
    if (idx === -1) {
      return { name: norm, dir: '' };
    }
    return { name: norm.slice(idx + 1), dir: norm.slice(0, idx) };
  }

  function showBanner(node, message) {
    if (message) {
      node.textContent = message;
      node.classList.remove('hidden');
    } else {
      node.textContent = '';
      node.classList.add('hidden');
    }
  }

  function reconcileSelection(repo) {
    if (!repo || !repo.files.length) {
      selectedPaths.clear();
      anchorIndex = -1;
      return;
    }
    const valid = new Set(repo.files.map((f) => f.path));
    for (const p of Array.from(selectedPaths)) {
      if (!valid.has(p)) {
        selectedPaths.delete(p);
      }
    }
    if (selectedPaths.size === 0) {
      selectedPaths.add(repo.files[0].path);
      anchorIndex = 0;
    } else {
      const firstSelected = repo.files.findIndex((f) => selectedPaths.has(f.path));
      if (anchorIndex < 0 || anchorIndex >= repo.files.length) {
        anchorIndex = firstSelected;
      }
    }
  }

  function renderTabs(repo) {
    el.repoTabs.innerHTML = '';
    if (state.repos.length <= 1) {
      el.repoTabs.classList.add('hidden');
      return;
    }
    el.repoTabs.classList.remove('hidden');
    for (const r of state.repos) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'repo-tab' + (repo && r.repoRoot === repo.repoRoot ? ' active' : '');
      const nameSpan = document.createElement('span');
      nameSpan.textContent = r.repoName;
      const countSpan = document.createElement('span');
      countSpan.className = 'repo-tab-count' + (r.files.length === 0 ? ' zero' : '');
      countSpan.textContent = r.files.length === 0 ? '✓' : String(r.files.length);
      btn.appendChild(nameSpan);
      btn.appendChild(countSpan);
      btn.addEventListener('click', () => {
        if (state.busy) {
          return;
        }
        vscode.postMessage({ type: 'selectRepo', repoRoot: r.repoRoot });
      });
      el.repoTabs.appendChild(btn);
    }
  }

  function renderList(repo) {
    el.conflictList.innerHTML = '';
    if (!repo) {
      el.conflictList.classList.add('hidden');
      el.resolvedState.classList.add('hidden');
      el.noConflictState.classList.remove('hidden');
      return;
    }

    el.noConflictState.classList.add('hidden');

    if (!repo.files.length) {
      el.conflictList.classList.add('hidden');
      el.resolvedState.classList.remove('hidden');
      el.resolvedTitle.textContent = `All ${repo.operationLabel} conflicts resolved!`;
      el.resolvedSub.textContent = repo.canContinue
        ? `Click "Continue ${repo.operationLabel}" below to finish.`
        : 'All unmerged files have been resolved.';
      return;
    }

    el.resolvedState.classList.add('hidden');
    el.conflictList.classList.remove('hidden');

    repo.files.forEach((file, index) => {
      const li = document.createElement('li');
      li.className = 'conflict-item' + (selectedPaths.has(file.path) ? ' selected' : '');
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', selectedPaths.has(file.path) ? 'true' : 'false');
      li.dataset.path = file.path;

      const pill = document.createElement('span');
      pill.className = 'status-pill';
      pill.textContent = file.code;
      pill.title = file.label;

      const main = document.createElement('span');
      main.className = 'item-main';
      const { name, dir } = splitPath(file.path);
      const nameSpan = document.createElement('span');
      nameSpan.className = 'item-name';
      nameSpan.textContent = name;
      main.appendChild(nameSpan);
      if (dir) {
        const dirSpan = document.createElement('span');
        dirSpan.className = 'item-dir';
        dirSpan.textContent = dir;
        dirSpan.title = file.path;
        main.appendChild(dirSpan);
      }

      const label = document.createElement('span');
      label.className = 'item-label';
      label.textContent = file.label;

      li.appendChild(pill);
      li.appendChild(main);
      li.appendChild(label);

      li.addEventListener('click', (ev) => {
        if (state.busy) {
          return;
        }
        if (ev.shiftKey && anchorIndex >= 0) {
          const start = Math.min(anchorIndex, index);
          const end = Math.max(anchorIndex, index);
          if (!ev.ctrlKey && !ev.metaKey) {
            selectedPaths.clear();
          }
          for (let i = start; i <= end; i++) {
            selectedPaths.add(repo.files[i].path);
          }
        } else if (ev.ctrlKey || ev.metaKey) {
          if (selectedPaths.has(file.path)) {
            selectedPaths.delete(file.path);
          } else {
            selectedPaths.add(file.path);
          }
          anchorIndex = index;
        } else {
          selectedPaths = new Set([file.path]);
          anchorIndex = index;
        }
        renderList(repo);
        updateButtons(repo);
      });

      li.addEventListener('dblclick', () => {
        if (state.busy) {
          return;
        }
        selectedPaths = new Set([file.path]);
        anchorIndex = index;
        vscode.postMessage({ type: 'openMerge', repoRoot: repo.repoRoot, path: file.path });
      });

      el.conflictList.appendChild(li);
    });
  }

  function updateButtons(repo) {
    const busy = state.busy;
    const count = selectedPaths.size;
    const hasFiles = !!repo && repo.files.length > 0;

    el.acceptYoursBtn.disabled = busy || !hasFiles || count === 0;
    el.acceptTheirsBtn.disabled = busy || !hasFiles || count === 0;
    el.mergeBtn.disabled = busy || !hasFiles || count !== 1;
    el.openFileBtn.disabled = busy || !hasFiles || count !== 1;
    el.externalMergeBtn.disabled = busy || !hasFiles || count !== 1;

    if (repo) {
      el.abortBtn.textContent = `Abort ${repo.operationLabel}`;
      el.abortBtn.disabled = busy || !repo.canAbort;
      el.continueBtn.textContent = `Continue ${repo.operationLabel}`;
      el.continueBtn.disabled = busy || !repo.canContinue || repo.files.length > 0;
    } else {
      el.abortBtn.textContent = 'Abort';
      el.abortBtn.disabled = true;
      el.continueBtn.textContent = 'Continue';
      el.continueBtn.disabled = true;
    }
  }

  function render() {
    const repo = activeRepo();
    reconcileSelection(repo);

    if (repo) {
      el.operationBadge.textContent = repo.operationLabel;
      el.operationBadge.classList.remove('hidden');

      el.countBadge.textContent =
        repo.files.length === 0 ? 'Resolved' : `${repo.files.length} unresolved`;
      el.countBadge.classList.toggle('resolved', repo.files.length === 0);
      el.countBadge.classList.remove('hidden');

      const refPart = repo.incomingRef ? ` ← ${repo.incomingRef}` : '';
      el.subtitleText.textContent = `${repo.repoName} (${repo.branch})${refPart}`;
      el.subtitleBar.classList.remove('hidden');
    } else {
      el.operationBadge.classList.add('hidden');
      el.countBadge.classList.add('hidden');
      el.subtitleBar.classList.add('hidden');
    }

    showBanner(el.infoBanner, state.infoMessage);
    showBanner(el.errorBanner, state.errorMessage);
    renderTabs(repo);
    renderList(repo);
    updateButtons(repo);

    el.loadingOverlay.classList.toggle('hidden', !state.busy);
  }

  function getSelectedArray() {
    const repo = activeRepo();
    if (!repo) {
      return [];
    }
    return repo.files.filter((f) => selectedPaths.has(f.path)).map((f) => f.path);
  }

  el.refreshBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'refresh' });
  });

  el.closeBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'close' });
  });

  el.footerCloseBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'close' });
  });

  el.acceptYoursBtn.addEventListener('click', () => {
    const repo = activeRepo();
    const paths = getSelectedArray();
    if (!repo || !paths.length) {
      return;
    }
    vscode.postMessage({ type: 'acceptYours', repoRoot: repo.repoRoot, paths });
  });

  el.acceptTheirsBtn.addEventListener('click', () => {
    const repo = activeRepo();
    const paths = getSelectedArray();
    if (!repo || !paths.length) {
      return;
    }
    vscode.postMessage({ type: 'acceptTheirs', repoRoot: repo.repoRoot, paths });
  });

  el.mergeBtn.addEventListener('click', () => {
    const repo = activeRepo();
    const paths = getSelectedArray();
    if (!repo || paths.length !== 1) {
      return;
    }
    vscode.postMessage({ type: 'openMerge', repoRoot: repo.repoRoot, path: paths[0] });
  });

  el.openFileBtn.addEventListener('click', () => {
    const repo = activeRepo();
    const paths = getSelectedArray();
    if (!repo || paths.length !== 1) {
      return;
    }
    vscode.postMessage({ type: 'openFile', repoRoot: repo.repoRoot, path: paths[0] });
  });

  el.externalMergeBtn.addEventListener('click', () => {
    const repo = activeRepo();
    const paths = getSelectedArray();
    if (!repo || paths.length !== 1) {
      return;
    }
    vscode.postMessage({ type: 'openExternalMerge', repoRoot: repo.repoRoot, path: paths[0] });
  });

  el.continueBtn.addEventListener('click', () => {
    const repo = activeRepo();
    if (!repo || !repo.canContinue || repo.files.length > 0) {
      return;
    }
    vscode.postMessage({
      type: 'continueOperation',
      repoRoot: repo.repoRoot,
      operation: repo.operation,
    });
  });

  el.abortBtn.addEventListener('click', () => {
    const repo = activeRepo();
    if (!repo || !repo.canAbort) {
      return;
    }
    vscode.postMessage({
      type: 'abortOperation',
      repoRoot: repo.repoRoot,
      operation: repo.operation,
    });
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      vscode.postMessage({ type: 'close' });
      return;
    }
    const repo = activeRepo();
    if (!repo || !repo.files.length || state.busy) {
      return;
    }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const delta = ev.key === 'ArrowDown' ? 1 : -1;
      const next =
        anchorIndex < 0
          ? 0
          : Math.max(0, Math.min(repo.files.length - 1, anchorIndex + delta));
      anchorIndex = next;
      selectedPaths = new Set([repo.files[next].path]);
      renderList(repo);
      updateButtons(repo);
      const selectedEl = el.conflictList.querySelector('.conflict-item.selected');
      if (selectedEl) {
        selectedEl.scrollIntoView({ block: 'nearest' });
      }
    } else if (ev.key === 'Enter') {
      const paths = getSelectedArray();
      if (paths.length === 1) {
        ev.preventDefault();
        vscode.postMessage({ type: 'openMerge', repoRoot: repo.repoRoot, path: paths[0] });
      }
    }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') {
      return;
    }
    switch (msg.type) {
      case 'state':
        state = msg.payload;
        render();
        break;
      case 'busy':
        state.busy = !!msg.busy;
        if (msg.message) {
          el.loadingMessage.textContent = msg.message;
        }
        el.loadingOverlay.classList.toggle('hidden', !state.busy);
        updateButtons(activeRepo());
        break;
      case 'error':
        state.errorMessage = msg.message;
        showBanner(el.errorBanner, msg.message);
        break;
      case 'info':
        state.infoMessage = msg.message;
        showBanner(el.infoBanner, msg.message);
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
