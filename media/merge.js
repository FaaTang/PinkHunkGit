(function () {
  const vscode = acquireVsCodeApi();

  const modeBadge = document.getElementById('modeBadge');
  const repoNameEl = document.getElementById('repoName');
  const filePathEl = document.getElementById('filePath');
  const conflictCounter = document.getElementById('conflictCounter');
  const leftHeader = document.getElementById('leftHeader');
  const rightHeader = document.getElementById('rightHeader');
  const blocksView = document.getElementById('blocksView');
  const freeEditView = document.getElementById('freeEditView');
  const freeLeftPre = document.getElementById('freeLeftPre');
  const freeRightPre = document.getElementById('freeRightPre');
  const freeResultInput = document.getElementById('freeResultInput');
  const errorBanner = document.getElementById('errorBanner');
  const statusText = document.getElementById('statusText');
  const prevConflictBtn = document.getElementById('prevConflictBtn');
  const nextConflictBtn = document.getElementById('nextConflictBtn');
  const acceptAllLeftBtn = document.getElementById('acceptAllLeftBtn');
  const acceptAllRightBtn = document.getElementById('acceptAllRightBtn');
  const toggleFreeEditBtn = document.getElementById('toggleFreeEditBtn');
  const resetBtn = document.getElementById('resetBtn');
  const openExternalBtn = document.getElementById('openExternalBtn');
  const cancelBtn = document.getElementById('cancelBtn');
  const applyBtn = document.getElementById('applyBtn');

  let mergeData = null;
  let chunks = [];
  let lineEnding = '\n';
  let activeConflictIndex = 0;
  let freeEditMode = false;
  let hasMarkers = false;

  function post(message) {
    vscode.postMessage(message);
  }

  function showError(message) {
    if (!message) {
      errorBanner.textContent = '';
      errorBanner.classList.add('hidden');
      return;
    }
    errorBanner.textContent = message;
    errorBanner.classList.remove('hidden');
  }

  function detectLineEnding(text) {
    return text.includes('\r\n') ? '\r\n' : '\n';
  }

  function normalizeLf(text) {
    return String(text || '').replace(/\r\n/g, '\n');
  }

  /**
   * Parse Git conflict markers into common + conflict chunks.
   * Note: in rebase, Git swaps ours/theirs inside markers (top = upstream/theirs, bottom = local/yours).
   */
  function parseConflictBlocks(rawText, mode) {
    const normalized = normalizeLf(rawText);
    const lines = normalized.split('\n');
    const result = [];
    let commonLines = [];
    let i = 0;
    let conflictId = 0;
    let foundAny = false;

    const flushCommon = () => {
      if (commonLines.length) {
        result.push({ type: 'common', text: commonLines.join('\n') });
        commonLines = [];
      }
    };

    while (i < lines.length) {
      const line = lines[i];
      if (line.startsWith('<<<<<<<')) {
        foundAny = true;
        flushCommon();
        const topLines = [];
        const baseLines = [];
        const bottomLines = [];
        let section = 'top';
        const rawBlock = [line];
        i++;

        while (i < lines.length) {
          const cur = lines[i];
          rawBlock.push(cur);
          if (cur.startsWith('|||||||') && section === 'top') {
            section = 'base';
          } else if (cur.startsWith('=======') && (section === 'top' || section === 'base')) {
            section = 'bottom';
          } else if (cur.startsWith('>>>>>>>') && section === 'bottom') {
            i++;
            break;
          } else if (section === 'top') {
            topLines.push(cur);
          } else if (section === 'base') {
            baseLines.push(cur);
          } else {
            bottomLines.push(cur);
          }
          i++;
        }

        const topText = topLines.join('\n');
        const bottomText = bottomLines.join('\n');
        const isRebase = mode === 'rebase';
        result.push({
          type: 'conflict',
          id: conflictId++,
          yours: isRebase ? bottomText : topText,
          theirs: isRebase ? topText : bottomText,
          base: baseLines.join('\n'),
          raw: rawBlock.join('\n'),
          resolution: null, // null | 'yours' | 'theirs' | 'both-lr' | 'both-rl' | 'custom'
          resultText: rawBlock.join('\n'),
        });
      } else {
        commonLines.push(line);
        i++;
      }
    }
    flushCommon();

    return { chunks: result, foundAny };
  }

  function buildChunksFromData(data) {
    lineEnding = detectLineEnding(data.workingContent || data.yoursContent || data.theirsContent || '\n');
    const parsed = parseConflictBlocks(data.workingContent || '', data.mode);
    hasMarkers = parsed.foundAny;

    if (parsed.foundAny) {
      return parsed.chunks;
    }

    // Fallback (e.g. delete/modify, add/add, or no markers in working file)
    return [
      {
        type: 'conflict',
        id: 0,
        yours: normalizeLf(data.yoursContent || ''),
        theirs: normalizeLf(data.theirsContent || ''),
        base: '',
        raw: normalizeLf(data.workingContent || data.yoursContent || ''),
        resolution: null,
        resultText: normalizeLf(data.workingContent || data.yoursContent || ''),
      },
    ];
  }

  function getConflictChunks() {
    return chunks.filter((c) => c.type === 'conflict');
  }

  function getUnresolvedCount() {
    if (freeEditMode) {
      const text = freeResultInput.value || '';
      const matches = text.match(/^<{7}/gm);
      return matches ? matches.length : 0;
    }
    return getConflictChunks().filter((c) => c.resolution === null).length;
  }

  function assembleMergedContent() {
    if (freeEditMode) {
      const text = normalizeLf(freeResultInput.value || '');
      return lineEnding === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
    }
    const text = chunks.map((c) => (c.type === 'common' ? c.text : c.resultText)).join('\n');
    return lineEnding === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
  }

  function applyChunkChoice(chunk, choice) {
    chunk.resolution = choice;
    if (choice === 'yours') {
      chunk.resultText = chunk.yours;
    } else if (choice === 'theirs') {
      chunk.resultText = chunk.theirs;
    } else if (choice === 'both-lr') {
      chunk.resultText = [chunk.yours, chunk.theirs].filter((s) => s.length > 0).join('\n');
    } else if (choice === 'both-rl') {
      chunk.resultText = [chunk.theirs, chunk.yours].filter((s) => s.length > 0).join('\n');
    }
    renderBlocks();
    updateCounters();
  }

  function updateCounters() {
    const conflicts = getConflictChunks();
    const unresolved = getUnresolvedCount();
    const total = conflicts.length;

    if (unresolved === 0) {
      conflictCounter.textContent = 'All resolved ✓';
      conflictCounter.classList.add('all-resolved');
      statusText.textContent = 'All conflicts resolved. Click "Apply & Mark Resolved" to save and stage.';
    } else {
      conflictCounter.textContent = `${unresolved} / ${total} unresolved`;
      conflictCounter.classList.remove('all-resolved');
      statusText.textContent = `${unresolved} conflict block(s) remaining. Use Left/Right buttons or edit the Result column directly.`;
    }

    prevConflictBtn.disabled = freeEditMode || total === 0;
    nextConflictBtn.disabled = freeEditMode || total === 0;
    acceptAllLeftBtn.disabled = total === 0;
    acceptAllRightBtn.disabled = total === 0;
  }

  function jumpToConflict(index) {
    const conflicts = getConflictChunks();
    if (!conflicts.length) {
      return;
    }
    activeConflictIndex = (index + conflicts.length) % conflicts.length;
    const target = conflicts[activeConflictIndex];
    const row = blocksView.querySelector(`[data-conflict-id="${target.id}"]`);
    if (row) {
      blocksView.querySelectorAll('.active-conflict').forEach((el) => el.classList.remove('active-conflict'));
      row.classList.add('active-conflict');
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function renderSideContent(text, emptyLabel) {
    if (!text) {
      const empty = document.createElement('div');
      empty.className = 'empty-side';
      empty.textContent = emptyLabel;
      return empty;
    }
    const pre = document.createElement('pre');
    pre.className = 'cell-pre';
    pre.textContent = text;
    return pre;
  }

  function renderBlocks() {
    blocksView.innerHTML = '';
    let conflictOrdinal = 0;

    for (const chunk of chunks) {
      const row = document.createElement('div');

      if (chunk.type === 'common') {
        row.className = 'block-row common';
        ['left', 'center', 'right'].forEach((side) => {
          const cell = document.createElement('div');
          cell.className = `block-cell ${side}`;
          const pre = document.createElement('pre');
          pre.className = 'cell-pre';
          pre.textContent = chunk.text;
          cell.appendChild(pre);
          row.appendChild(cell);
        });
        blocksView.appendChild(row);
        continue;
      }

      const currentIdx = conflictOrdinal++;
      row.className = 'block-row conflict' + (chunk.resolution ? ' resolved' : '');
      row.dataset.conflictId = String(chunk.id);
      if (currentIdx === activeConflictIndex) {
        row.classList.add('active-conflict');
      }

      // LEFT (Yours)
      const leftCell = document.createElement('div');
      leftCell.className = 'block-cell left';
      const leftBar = document.createElement('div');
      leftBar.className = 'conflict-bar';
      const leftTag = document.createElement('span');
      leftTag.textContent = `Conflict #${currentIdx + 1} · Left`;
      const leftActions = document.createElement('div');
      leftActions.className = 'conflict-bar-actions';
      const useLeftBtn = document.createElement('button');
      useLeftBtn.type = 'button';
      useLeftBtn.textContent = 'Accept »';
      useLeftBtn.title = 'Use Yours (Left) for this conflict';
      if (chunk.resolution === 'yours') {
        useLeftBtn.classList.add('is-selected');
      }
      useLeftBtn.addEventListener('click', () => {
        activeConflictIndex = currentIdx;
        applyChunkChoice(chunk, 'yours');
      });
      leftActions.appendChild(useLeftBtn);
      leftBar.appendChild(leftTag);
      leftBar.appendChild(leftActions);
      leftCell.appendChild(leftBar);
      leftCell.appendChild(renderSideContent(chunk.yours, '(empty on left)'));

      // CENTER (Result)
      const centerCell = document.createElement('div');
      centerCell.className = 'block-cell center';
      const centerBar = document.createElement('div');
      centerBar.className = 'conflict-bar';
      const statusSpan = document.createElement('span');
      statusSpan.textContent = chunk.resolution
        ? `Result (${chunk.resolution === 'custom' ? 'edited' : chunk.resolution})`
        : 'Unresolved';
      const centerActions = document.createElement('div');
      centerActions.className = 'conflict-bar-actions';

      const bothLrBtn = document.createElement('button');
      bothLrBtn.type = 'button';
      bothLrBtn.textContent = 'Both (L+R)';
      bothLrBtn.title = 'Keep Left then Right';
      if (chunk.resolution === 'both-lr') {
        bothLrBtn.classList.add('is-selected');
      }
      bothLrBtn.addEventListener('click', () => {
        activeConflictIndex = currentIdx;
        applyChunkChoice(chunk, 'both-lr');
      });

      const bothRlBtn = document.createElement('button');
      bothRlBtn.type = 'button';
      bothRlBtn.textContent = 'Both (R+L)';
      bothRlBtn.title = 'Keep Right then Left';
      if (chunk.resolution === 'both-rl') {
        bothRlBtn.classList.add('is-selected');
      }
      bothRlBtn.addEventListener('click', () => {
        activeConflictIndex = currentIdx;
        applyChunkChoice(chunk, 'both-rl');
      });

      centerActions.appendChild(bothLrBtn);
      centerActions.appendChild(bothRlBtn);
      centerBar.appendChild(statusSpan);
      centerBar.appendChild(centerActions);
      centerCell.appendChild(centerBar);

      const textarea = document.createElement('textarea');
      textarea.className = 'result-textarea';
      textarea.spellcheck = false;
      textarea.value = chunk.resultText;
      textarea.addEventListener('focus', () => {
        activeConflictIndex = currentIdx;
      });
      textarea.addEventListener('input', () => {
        chunk.resultText = textarea.value;
        chunk.resolution = 'custom';
        row.classList.add('resolved');
        statusSpan.textContent = 'Result (edited)';
        updateCounters();
      });
      centerCell.appendChild(textarea);

      // RIGHT (Theirs)
      const rightCell = document.createElement('div');
      rightCell.className = 'block-cell right';
      const rightBar = document.createElement('div');
      rightBar.className = 'conflict-bar';
      const rightActions = document.createElement('div');
      rightActions.className = 'conflict-bar-actions';
      const useRightBtn = document.createElement('button');
      useRightBtn.type = 'button';
      useRightBtn.textContent = '« Accept';
      useRightBtn.title = 'Use Theirs (Right) for this conflict';
      if (chunk.resolution === 'theirs') {
        useRightBtn.classList.add('is-selected');
      }
      useRightBtn.addEventListener('click', () => {
        activeConflictIndex = currentIdx;
        applyChunkChoice(chunk, 'theirs');
      });
      rightActions.appendChild(useRightBtn);
      const rightTag = document.createElement('span');
      rightTag.textContent = `Right · Conflict #${currentIdx + 1}`;
      rightBar.appendChild(rightActions);
      rightBar.appendChild(rightTag);
      rightCell.appendChild(rightBar);
      rightCell.appendChild(renderSideContent(chunk.theirs, '(empty on right)'));

      row.appendChild(leftCell);
      row.appendChild(centerCell);
      row.appendChild(rightCell);
      blocksView.appendChild(row);
    }
  }

  function setFreeEditMode(enabled) {
    if (enabled === freeEditMode) {
      return;
    }
    if (enabled) {
      freeResultInput.value = normalizeLf(assembleMergedContent());
      freeLeftPre.textContent = normalizeLf(mergeData?.yoursContent || '');
      freeRightPre.textContent = normalizeLf(mergeData?.theirsContent || '');
      freeEditMode = true;
      blocksView.classList.add('hidden');
      freeEditView.classList.remove('hidden');
      toggleFreeEditBtn.textContent = 'Block View';
    } else {
      freeEditMode = false;
      freeEditView.classList.add('hidden');
      blocksView.classList.remove('hidden');
      toggleFreeEditBtn.textContent = 'Full Edit';
      renderBlocks();
    }
    updateCounters();
  }

  function initView(data) {
    mergeData = data;
    showError('');
    modeBadge.textContent = (data.mode || 'merge').toUpperCase();
    repoNameEl.textContent = data.repoName ? `${data.repoName} /` : '';
    filePathEl.textContent = data.relativePath;
    filePathEl.title = data.relativePath;
    leftHeader.textContent = data.yoursLabel || 'Yours (Local)';
    rightHeader.textContent = data.theirsLabel || 'Theirs (Remote)';
    chunks = buildChunksFromData(data);
    activeConflictIndex = 0;
    freeEditMode = false;
    blocksView.classList.remove('hidden');
    freeEditView.classList.add('hidden');
    toggleFreeEditBtn.textContent = 'Full Edit';
    renderBlocks();
    updateCounters();
  }

  prevConflictBtn.addEventListener('click', () => jumpToConflict(activeConflictIndex - 1));
  nextConflictBtn.addEventListener('click', () => jumpToConflict(activeConflictIndex + 1));

  acceptAllLeftBtn.addEventListener('click', () => {
    if (freeEditMode) {
      freeResultInput.value = normalizeLf(mergeData?.yoursContent || '');
      updateCounters();
      return;
    }
    for (const c of getConflictChunks()) {
      if (c.resolution === null) {
        c.resolution = 'yours';
        c.resultText = c.yours;
      }
    }
    renderBlocks();
    updateCounters();
  });

  acceptAllRightBtn.addEventListener('click', () => {
    if (freeEditMode) {
      freeResultInput.value = normalizeLf(mergeData?.theirsContent || '');
      updateCounters();
      return;
    }
    for (const c of getConflictChunks()) {
      if (c.resolution === null) {
        c.resolution = 'theirs';
        c.resultText = c.theirs;
      }
    }
    renderBlocks();
    updateCounters();
  });

  toggleFreeEditBtn.addEventListener('click', () => setFreeEditMode(!freeEditMode));

  resetBtn.addEventListener('click', () => {
    if (mergeData) {
      initView(mergeData);
    }
  });

  freeResultInput.addEventListener('input', updateCounters);

  openExternalBtn.addEventListener('click', () => post({ type: 'openExternal' }));
  cancelBtn.addEventListener('click', () => post({ type: 'cancel' }));
  applyBtn.addEventListener('click', () => {
    post({
      type: 'apply',
      content: assembleMergedContent(),
      unresolvedCount: getUnresolvedCount(),
    });
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'init') {
      initView(msg.payload);
    } else if (msg.type === 'error') {
      showError(msg.message);
    }
  });

  post({ type: 'ready' });
})();
