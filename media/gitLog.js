(function () {
  const vscode = acquireVsCodeApi();

  const PALETTE = [
    '#3fb950',
    '#58a6ff',
    '#bc8cff',
    '#d29922',
    '#f778ba',
    '#39c5cf',
    '#ffa657',
    '#ff7b72',
  ];

  const REPO_COLORS = [
    '#b5637a',
    '#4f9e6f',
    '#5d7bd5',
    '#a3754a',
    '#7c63b5',
    '#4a8fa3',
    '#c47d4e',
    '#8b6f9e',
  ];

  const ROW_H = 22;
  const LANE_W = 13;
  const PAD_X = 8;

  const el = {
    branchFilterInput: document.getElementById('branchFilterInput'),
    toggleBranchesBtn: document.getElementById('toggleBranchesBtn'),
    repoSelect: document.getElementById('repoSelect'),
    queryInput: document.getElementById('queryInput'),
    regexBtn: document.getElementById('regexBtn'),
    caseBtn: document.getElementById('caseBtn'),
    userInput: document.getElementById('userInput'),
    dateSelect: document.getElementById('dateSelect'),
    pathInput: document.getElementById('pathInput'),
    clearFiltersBtn: document.getElementById('clearFiltersBtn'),
    refreshBtn: document.getElementById('refreshBtn'),
    errorBanner: document.getElementById('errorBanner'),
    branchesPane: document.getElementById('branchesPane'),
    branchesTree: document.getElementById('branchesTree'),
    splitterLeft: document.getElementById('splitterLeft'),
    splitterRight: document.getElementById('splitterRight'),
    commitsScroll: document.getElementById('commitsScroll'),
    commitsList: document.getElementById('commitsList'),
    emptyCommits: document.getElementById('emptyCommits'),
    loadMoreWrap: document.getElementById('loadMoreWrap'),
    loadMoreBtn: document.getElementById('loadMoreBtn'),
    detailsPane: document.getElementById('detailsPane'),
    showDiffBtn: document.getElementById('showDiffBtn'),
    expandFilesBtn: document.getElementById('expandFilesBtn'),
    collapseFilesBtn: document.getElementById('collapseFilesBtn'),
    filesHeaderTitle: document.getElementById('filesHeaderTitle'),
    filesList: document.getElementById('filesList'),
    commitMeta: document.getElementById('commitMeta'),
    contextMenu: document.getElementById('contextMenu'),
    busyOverlay: document.getElementById('busyOverlay'),
    busyMessage: document.getElementById('busyMessage'),
  };

  let state = {
    repos: [],
    selectedRepoRoot: undefined,
    branchTree: undefined,
    branchTrees: [],
    commits: [],
    hasMore: false,
    selectedBranch: '__ALL__',
    query: '',
    isRegex: false,
    caseSensitive: false,
    user: '',
    date: 'all',
    path: '',
  };

  let selectedHash = undefined;
  let currentDetails = undefined;
  let selectedFilePath = undefined;
  let contextTargetCommit = undefined;
  let filterTimer = undefined;
  const collapsedTreeNodes = new Set(['group:remote', 'group:tags']);
  const collapsedDirs = new Set();

  function hashColor(name) {
    let h = 0;
    const s = String(name || '');
    for (let i = 0; i < s.length; i++) {
      h = (h * 31 + s.charCodeAt(i)) | 0;
    }
    return REPO_COLORS[Math.abs(h) % REPO_COLORS.length];
  }

  function formatIdeaDate(isoDate, fallback) {
    if (!isoDate) {
      return fallback || '';
    }
    const d = new Date(isoDate.replace(' ', 'T').replace(/\s+([+-]\d{2})(\d{2})$/, '$1:$2'));
    if (Number.isNaN(d.getTime())) {
      return fallback || isoDate;
    }
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return `Today ${hhmm}`;
    }
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hhmm}`;
  }

  function formatDetailDate(isoDate) {
    if (!isoDate) {
      return '';
    }
    const d = new Date(isoDate.replace(' ', 'T').replace(/\s+([+-]\d{2})(\d{2})$/, '$1:$2'));
    if (Number.isNaN(d.getTime())) {
      return isoDate;
    }
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} at ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function currentRepoName() {
    const r = state.repos.find((x) => x.rootPath === state.selectedRepoRoot);
    return (r && r.name) || (state.branchTree && state.branchTree.repoName) || '';
  }

  function showError(message) {
    if (message) {
      el.errorBanner.textContent = message;
      el.errorBanner.classList.remove('hidden');
    } else {
      el.errorBanner.textContent = '';
      el.errorBanner.classList.add('hidden');
    }
  }

  function hideContextMenu() {
    el.contextMenu.classList.add('hidden');
    contextTargetCommit = undefined;
  }

  function emitFilterChange(immediate) {
    if (filterTimer) {
      clearTimeout(filterTimer);
      filterTimer = undefined;
    }
    const send = () => {
      vscode.postMessage({
        type: 'applyFilter',
        branch: state.selectedBranch,
        query: el.queryInput.value,
        isRegex: state.isRegex,
        caseSensitive: state.caseSensitive,
        user: el.userInput.value,
        date: el.dateSelect.value,
        path: el.pathInput.value,
      });
    };
    if (immediate) {
      send();
    } else {
      filterTimer = setTimeout(send, 260);
    }
  }

  function computeDagLayout(commits) {
    let activeLanes = [];
    let nextColorIdx = 0;
    const rows = [];
    let maxLanes = 1;

    function allocColor() {
      const c = PALETTE[nextColorIdx % PALETTE.length];
      nextColorIdx += 1;
      return c;
    }

    for (const commit of commits) {
      let laneIdx = activeLanes.findIndex((l) => l.hash === commit.hash);
      let nodeColor;
      if (laneIdx === -1) {
        nodeColor = allocColor();
        laneIdx = activeLanes.length;
        activeLanes.push({ hash: commit.hash, color: nodeColor });
      } else {
        nodeColor = activeLanes[laneIdx].color;
      }

      const incomingLanes = activeLanes.map((l, idx) => ({
        lane: idx,
        color: l.color,
        isTarget: l.hash === commit.hash,
      }));

      const nextLanes = [];
      const outgoing = [];
      const seenHashes = new Map();

      function ensureLane(targetHash, preferredColor) {
        if (seenHashes.has(targetHash)) {
          return seenHashes.get(targetHash);
        }
        const idx = nextLanes.length;
        nextLanes.push({ hash: targetHash, color: preferredColor });
        seenHashes.set(targetHash, idx);
        return idx;
      }

      for (let i = 0; i < activeLanes.length; i++) {
        const lane = activeLanes[i];
        if (lane.hash !== commit.hash) {
          const toIdx = ensureLane(lane.hash, lane.color);
          outgoing.push({ from: i, to: toIdx, color: lane.color });
        } else if (i === laneIdx) {
          const parents = commit.parents || [];
          if (parents.length > 0) {
            const firstTo = ensureLane(parents[0], nodeColor);
            outgoing.push({ from: laneIdx, to: firstTo, color: nodeColor });
            for (let p = 1; p < parents.length; p++) {
              const pColor = allocColor();
              const pTo = ensureLane(parents[p], pColor);
              outgoing.push({ from: laneIdx, to: pTo, color: pColor });
            }
          }
        }
      }

      const rowWidthLanes = Math.max(activeLanes.length, nextLanes.length, 1);
      if (rowWidthLanes > maxLanes) {
        maxLanes = rowWidthLanes;
      }

      const isHead = (commit.refs || []).some((r) => r.kind === 'head');
      rows.push({
        nodeLane: laneIdx,
        nodeColor,
        isHead,
        incomingLanes,
        outgoing,
      });

      activeLanes = nextLanes;
    }

    return { rows, maxLanes: Math.min(maxLanes, 12) };
  }

  function buildDagSvg(row, graphWidth) {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'dag-svg');
    svg.setAttribute('width', String(graphWidth));
    svg.setAttribute('height', String(ROW_H));
    svg.setAttribute('viewBox', `0 0 ${graphWidth} ${ROW_H}`);

    const midY = ROW_H / 2;
    const nodeX = PAD_X + row.nodeLane * LANE_W;

    function addPath(d, color) {
      const path = document.createElementNS(svgNS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', color);
      path.setAttribute('stroke-width', '1.6');
      path.setAttribute('stroke-linecap', 'round');
      svg.appendChild(path);
    }

    for (const inc of row.incomingLanes) {
      const x = PAD_X + inc.lane * LANE_W;
      if (inc.isTarget && inc.lane !== row.nodeLane) {
        addPath(`M ${x} 0 C ${x} ${midY * 0.7}, ${nodeX} ${midY * 0.3}, ${nodeX} ${midY}`, inc.color);
      } else {
        addPath(`M ${x} 0 L ${x} ${midY}`, inc.color);
      }
    }

    for (const out of row.outgoing) {
      const x1 = PAD_X + out.from * LANE_W;
      const x2 = PAD_X + out.to * LANE_W;
      if (x1 === x2) {
        addPath(`M ${x1} ${midY} L ${x2} ${ROW_H}`, out.color);
      } else {
        addPath(
          `M ${x1} ${midY} C ${x1} ${midY + (ROW_H - midY) * 0.65}, ${x2} ${midY + (ROW_H - midY) * 0.35}, ${x2} ${ROW_H}`,
          out.color
        );
      }
    }

    const circle = document.createElementNS(svgNS, 'circle');
    circle.setAttribute('cx', String(nodeX));
    circle.setAttribute('cy', String(midY));
    if (row.isHead) {
      circle.setAttribute('r', '4.2');
      circle.setAttribute('fill', 'var(--bg)');
      circle.setAttribute('stroke', '#3fb950');
      circle.setAttribute('stroke-width', '2');
    } else {
      circle.setAttribute('r', '3.2');
      circle.setAttribute('fill', row.nodeColor);
      circle.setAttribute('stroke', 'var(--bg)');
      circle.setAttribute('stroke-width', '0.8');
    }
    svg.appendChild(circle);

    return svg;
  }

  function renderRepos() {
    el.repoSelect.innerHTML = '';
    if (state.repos.length <= 1) {
      el.repoSelect.classList.add('hidden');
      return;
    }
    el.repoSelect.classList.remove('hidden');
    for (const r of state.repos) {
      const opt = document.createElement('option');
      opt.value = r.rootPath;
      opt.textContent = r.name;
      if (r.rootPath === state.selectedRepoRoot) {
        opt.selected = true;
      }
      el.repoSelect.appendChild(opt);
    }
  }

  function makeRepoSwatch(repoName) {
    const sw = document.createElement('span');
    sw.className = 'repo-swatch';
    sw.style.background = hashColor(repoName);
    return sw;
  }

  function renderBranchesTree() {
    el.branchesTree.innerHTML = '';
    const trees =
      state.branchTrees && state.branchTrees.length
        ? state.branchTrees
        : state.branchTree
          ? [state.branchTree]
          : [];
    if (!trees.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-hint';
      empty.textContent = 'No repository';
      el.branchesTree.appendChild(empty);
      return;
    }

    const filter = (el.branchFilterInput.value || '').trim().toLowerCase();
    const isMulti = trees.length > 1;

    // Top item: HEAD (Current Branch)
    if (!filter || 'head (current branch)'.includes(filter)) {
      const headRow = document.createElement('div');
      headRow.className =
        'tree-row' + (state.selectedBranch === 'HEAD' ? ' selected' : '');
      headRow.style.paddingLeft = '12px';
      const lbl = document.createElement('span');
      lbl.className = 'tree-label';
      lbl.textContent = 'HEAD (Current Branch)';
      headRow.appendChild(lbl);
      headRow.addEventListener('click', () => {
        state.selectedBranch = 'HEAD';
        renderBranchesTree();
        emitFilterChange(true);
      });
      el.branchesTree.appendChild(headRow);
    }

    function appendSection(groupKey, title, itemGetter, dotKind) {
      const filteredPerRepo = trees
        .map((tree) => ({
          tree,
          items: itemGetter(tree).filter((it) =>
            filter ? it.label.toLowerCase().includes(filter) : true
          ),
        }))
        .filter((x) => x.items.length > 0);

      if (!filteredPerRepo.length) {
        return;
      }

      const sectionCollapsed = !filter && collapsedTreeNodes.has(groupKey);
      const secRow = document.createElement('div');
      secRow.className = 'tree-row';
      secRow.style.paddingLeft = '6px';
      const caret = document.createElement('span');
      caret.className = 'tree-caret';
      caret.textContent = sectionCollapsed ? '▸' : '▾';
      const lbl = document.createElement('span');
      lbl.className = 'tree-label';
      lbl.textContent = title;
      secRow.appendChild(caret);
      secRow.appendChild(lbl);
      secRow.addEventListener('click', () => {
        if (collapsedTreeNodes.has(groupKey)) {
          collapsedTreeNodes.delete(groupKey);
        } else {
          collapsedTreeNodes.add(groupKey);
        }
        renderBranchesTree();
      });
      el.branchesTree.appendChild(secRow);

      if (sectionCollapsed) {
        return;
      }

      for (const { tree, items } of filteredPerRepo) {
        const isCurrentRepo = tree.repoRoot === state.selectedRepoRoot;
        const repoKey = `${groupKey}:${tree.repoRoot}`;
        // In multi-repo mode, keep active repo expanded and others collapsed by default until clicked.
        if (isMulti && !isCurrentRepo && !collapsedTreeNodes.has(`__opened__:${repoKey}`) && !filter) {
          collapsedTreeNodes.add(repoKey);
        }
        const repoCollapsed = !filter && isMulti && collapsedTreeNodes.has(repoKey);

        if (isMulti) {
          const rRow = document.createElement('div');
          rRow.className = 'tree-row';
          rRow.style.paddingLeft = '18px';
          const rCaret = document.createElement('span');
          rCaret.className = 'tree-caret';
          rCaret.textContent = repoCollapsed ? '▸' : '▾';
          const rLbl = document.createElement('span');
          rLbl.className = 'tree-label';
          rLbl.textContent = tree.repoName;
          rRow.appendChild(rCaret);
          rRow.appendChild(makeRepoSwatch(tree.repoName));
          rRow.appendChild(rLbl);
          rRow.addEventListener('click', () => {
            if (collapsedTreeNodes.has(repoKey)) {
              collapsedTreeNodes.delete(repoKey);
              collapsedTreeNodes.add(`__opened__:${repoKey}`);
            } else {
              collapsedTreeNodes.add(repoKey);
              collapsedTreeNodes.delete(`__opened__:${repoKey}`);
            }
            renderBranchesTree();
          });
          el.branchesTree.appendChild(rRow);
        }

        if (repoCollapsed) {
          continue;
        }

        const itemPad = isMulti ? '38px' : '22px';
        for (const it of items) {
          const bRow = document.createElement('div');
          const isSel = isCurrentRepo && state.selectedBranch === it.value;
          bRow.className = 'tree-row' + (isSel ? ' selected' : '');
          bRow.style.paddingLeft = itemPad;
          bRow.title = `${tree.repoName}: ${it.label}`;

          const glyph = document.createElement('span');
          glyph.className = 'branch-glyph';
          if (it.current) {
            glyph.classList.add('glyph-current');
            glyph.textContent = '🏷';
          } else if (dotKind === 'remote') {
            glyph.classList.add('glyph-remote');
            glyph.textContent = '⎇';
          } else if (dotKind === 'tag') {
            glyph.classList.add('glyph-tag');
            glyph.textContent = '◆';
          } else {
            glyph.classList.add('glyph-branch');
            glyph.textContent = '⎇';
          }

          const bLbl = document.createElement('span');
          bLbl.className = 'tree-label';
          bLbl.textContent = it.label;

          bRow.appendChild(glyph);
          bRow.appendChild(bLbl);

          if (it.behind > 0 || it.ahead > 0) {
            const sync = document.createElement('span');
            sync.className = 'branch-sync';
            const parts = [];
            if (it.behind > 0) {
              parts.push(`↙${it.behind}`);
            }
            if (it.ahead > 0) {
              parts.push(`↗${it.ahead}`);
            }
            sync.textContent = parts.join(' ');
            bRow.appendChild(sync);
          }

          bRow.addEventListener('click', () => {
            if (isCurrentRepo) {
              state.selectedBranch = it.value;
              renderBranchesTree();
              emitFilterChange(true);
            } else {
              state.selectedRepoRoot = tree.repoRoot;
              state.selectedBranch = it.value;
              vscode.postMessage({
                type: 'selectRepoBranch',
                repoRoot: tree.repoRoot,
                branch: it.value,
              });
            }
          });
          el.branchesTree.appendChild(bRow);
        }
      }
    }

    appendSection(
      'group:local',
      'Local',
      (t) =>
        t.local.map((b) => ({
          value: b.name,
          label: b.name,
          current: b.current,
          ahead: b.ahead || 0,
          behind: b.behind || 0,
        })),
      'local'
    );
    appendSection(
      'group:remote',
      'Remote',
      (t) =>
        t.remote.map((r) => ({
          value: r.fullName,
          label: r.fullName,
          current: false,
          ahead: 0,
          behind: 0,
        })),
      'remote'
    );
    appendSection(
      'group:tags',
      'Tags',
      (t) =>
        t.tags.map((tag) => ({
          value: tag,
          label: tag,
          current: false,
          ahead: 0,
          behind: 0,
        })),
      'tag'
    );
  }

  function renderCommits() {
    el.commitsList.innerHTML = '';
    if (!state.commits.length) {
      el.emptyCommits.classList.remove('hidden');
      el.loadMoreWrap.classList.add('hidden');
      return;
    }
    el.emptyCommits.classList.add('hidden');

    if (!selectedHash || !state.commits.some((c) => c.hash === selectedHash)) {
      selectedHash = state.commits[0].hash;
    }

    const dag = computeDagLayout(state.commits);
    const graphWidth = PAD_X * 2 + Math.max(0, dag.maxLanes - 1) * LANE_W;
    const frag = document.createDocumentFragment();

    state.commits.forEach((commit, idx) => {
      const isMerge = (commit.parents || []).length > 1;
      const row = document.createElement('div');
      row.className =
        'commit-row' +
        (commit.hash === selectedHash ? ' selected' : '') +
        (isMerge ? ' merge-commit' : '');
      row.dataset.hash = commit.hash;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', commit.hash === selectedHash ? 'true' : 'false');

      const author = document.createElement('span');
      author.className = 'commit-author';
      author.textContent = commit.author;
      author.title = commit.authorEmail ? `${commit.author} <${commit.authorEmail}>` : commit.author;

      const date = document.createElement('span');
      date.className = 'commit-date';
      date.textContent = formatIdeaDate(commit.isoDate, commit.date);
      date.title = commit.isoDate || commit.date;

      const main = document.createElement('div');
      main.className = 'commit-main';

      for (const ref of commit.refs || []) {
        const badge = document.createElement('span');
        badge.className = `ref-badge ref-${ref.kind}`;
        badge.textContent = ref.name;
        badge.title = ref.name;
        main.appendChild(badge);
      }

      const subject = document.createElement('span');
      subject.className = 'commit-subject';
      subject.textContent = commit.subject || '(no message)';
      subject.title = commit.subject || '';
      main.appendChild(subject);

      // IDEA 图 2 列顺序：Author | Date | DAG Graph | Refs + Message
      row.appendChild(author);
      row.appendChild(date);
      row.appendChild(buildDagSvg(dag.rows[idx], graphWidth));
      row.appendChild(main);

      row.addEventListener('click', () => {
        hideContextMenu();
        selectCommitHash(commit.hash);
      });

      row.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        selectCommitHash(commit.hash);
        openContextMenu(ev.clientX, ev.clientY, commit);
      });

      frag.appendChild(row);
    });

    el.commitsList.appendChild(frag);
    el.loadMoreWrap.classList.toggle('hidden', !state.hasMore);
  }

  function selectCommitHash(hash) {
    if (selectedHash === hash) {
      return;
    }
    selectedHash = hash;
    for (const node of el.commitsList.querySelectorAll('.commit-row')) {
      const isSel = node.dataset.hash === hash;
      node.classList.toggle('selected', isSel);
      node.setAttribute('aria-selected', isSel ? 'true' : 'false');
    }
    vscode.postMessage({ type: 'selectCommit', hash });
  }

  /**
   * Build a compact IDEA-style hierarchical directory tree for changed files.
   */
  function buildFileTree(files) {
    const root = { dirs: new Map(), files: [], count: 0 };
    for (const file of files) {
      const norm = file.path.replace(/\\/g, '/');
      const segs = norm.split('/').filter(Boolean);
      const fileName = segs.pop() || norm;
      let node = root;
      node.count += 1;
      for (const seg of segs) {
        if (!node.dirs.has(seg)) {
          node.dirs.set(seg, { name: seg, dirs: new Map(), files: [], count: 0 });
        }
        node = node.dirs.get(seg);
        node.count += 1;
      }
      node.files.push({ ...file, fileName });
    }

    function compact(dirNode, prefix) {
      const keys = Array.from(dirNode.dirs.keys()).sort((a, b) => a.localeCompare(b));
      const children = keys.map((k) => {
        let cur = dirNode.dirs.get(k);
        let label = cur.name;
        let fullKey = prefix ? `${prefix}/${cur.name}` : cur.name;
        while (cur.files.length === 0 && cur.dirs.size === 1) {
          const onlyChild = cur.dirs.values().next().value;
          label = `${label}/${onlyChild.name}`;
          fullKey = `${fullKey}/${onlyChild.name}`;
          cur = onlyChild;
        }
        return {
          key: fullKey,
          label,
          count: cur.count,
          dirs: compact(cur, fullKey),
          files: cur.files.sort((a, b) => a.fileName.localeCompare(b.fileName)),
        };
      });
      return children;
    }

    return {
      dirs: compact(root, ''),
      files: root.files.sort((a, b) => a.fileName.localeCompare(b.fileName)),
      count: root.count,
    };
  }

  function renderFileTreeNodes(container, dirs, files, depth) {
    for (const dir of dirs) {
      const collapsed = collapsedDirs.has(dir.key);
      const row = document.createElement('div');
      row.className = 'ftree-row';
      row.style.paddingLeft = `${depth * 14 + 6}px`;
      row.title = dir.key;

      const caret = document.createElement('span');
      caret.className = 'tree-caret';
      caret.textContent = collapsed ? '▸' : '▾';

      const icon = document.createElement('span');
      icon.className = 'ftree-folder-icon';
      icon.textContent = '📁';

      const name = document.createElement('span');
      name.className = 'ftree-name';
      name.textContent = dir.label;

      const meta = document.createElement('span');
      meta.className = 'ftree-meta';
      meta.textContent = `${dir.count} ${dir.count === 1 ? 'file' : 'files'}`;

      row.appendChild(caret);
      row.appendChild(icon);
      row.appendChild(name);
      row.appendChild(meta);
      row.addEventListener('click', () => {
        if (collapsedDirs.has(dir.key)) {
          collapsedDirs.delete(dir.key);
        } else {
          collapsedDirs.add(dir.key);
        }
        if (currentDetails) {
          renderFilesTree(currentDetails);
        }
      });
      container.appendChild(row);

      if (!collapsed) {
        renderFileTreeNodes(container, dir.dirs, dir.files, depth + 1);
      }
    }

    for (const file of files) {
      const row = document.createElement('div');
      row.className = 'ftree-row' + (file.path === selectedFilePath ? ' selected' : '');
      row.style.paddingLeft = `${depth * 14 + 20}px`;
      row.dataset.path = file.path;
      row.title = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;

      const st = document.createElement('span');
      st.className = `file-status st-${file.status}`;
      st.textContent = file.status;

      const name = document.createElement('span');
      name.className = `ftree-name file-name-${file.status}`;
      name.textContent = file.fileName;

      row.appendChild(st);
      row.appendChild(name);

      row.addEventListener('click', () => {
        selectedFilePath = file.path;
        for (const item of el.filesList.querySelectorAll('.ftree-row[data-path]')) {
          item.classList.toggle('selected', item.dataset.path === file.path);
        }
      });
      row.addEventListener('dblclick', () => {
        openSelectedFileDiff(file);
      });
      container.appendChild(row);
    }
  }

  function renderFilesTree(details) {
    el.filesList.innerHTML = '';
    el.filesHeaderTitle.textContent = details ? `${details.files.length} files` : '';
    if (!details || !details.files.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-hint';
      empty.textContent = 'No changed files in this commit.';
      el.filesList.appendChild(empty);
      return;
    }

    if (!selectedFilePath || !details.files.some((f) => f.path === selectedFilePath)) {
      selectedFilePath = details.files[0].path;
    }

    const repoName = currentRepoName() || 'Repository';
    const rootCollapsed = collapsedDirs.has('__ROOT__');
    const rootRow = document.createElement('div');
    rootRow.className = 'ftree-row';
    rootRow.style.paddingLeft = '6px';

    const rCaret = document.createElement('span');
    rCaret.className = 'tree-caret';
    rCaret.textContent = rootCollapsed ? '▸' : '▾';
    const rName = document.createElement('span');
    rName.className = 'ftree-name';
    rName.textContent = repoName;
    const rMeta = document.createElement('span');
    rMeta.className = 'ftree-meta';
    rMeta.textContent = `${details.files.length} ${details.files.length === 1 ? 'file' : 'files'}`;

    rootRow.appendChild(rCaret);
    rootRow.appendChild(makeRepoSwatch(repoName));
    rootRow.appendChild(rName);
    rootRow.appendChild(rMeta);
    rootRow.addEventListener('click', () => {
      if (collapsedDirs.has('__ROOT__')) {
        collapsedDirs.delete('__ROOT__');
      } else {
        collapsedDirs.add('__ROOT__');
      }
      renderFilesTree(details);
    });
    el.filesList.appendChild(rootRow);

    if (!rootCollapsed) {
      const tree = buildFileTree(details.files);
      renderFileTreeNodes(el.filesList, tree.dirs, tree.files, 1);
    }
  }

  function renderCommitDetails(details) {
    currentDetails = details;
    if (!details) {
      renderFilesTree(undefined);
      el.commitMeta.innerHTML = '<div class="empty-hint">Select a commit to view details.</div>';
      return;
    }

    renderFilesTree(details);

    el.commitMeta.innerHTML = '';
    const msgDiv = document.createElement('div');
    msgDiv.className = 'meta-message';
    msgDiv.textContent = details.message || '(no message)';

    const repoName = currentRepoName();
    const authorLine = document.createElement('div');
    authorLine.className = 'meta-author-line';
    if (repoName) {
      authorLine.appendChild(makeRepoSwatch(repoName));
    }
    const hashSpan = document.createElement('span');
    hashSpan.className = 'meta-hash';
    hashSpan.textContent = details.shortHash;
    hashSpan.title = `Click to copy full hash: ${details.hash}`;
    hashSpan.addEventListener('click', () => {
      vscode.postMessage({ type: 'copyHash', hash: details.hash });
    });
    const authorSpan = document.createElement('span');
    authorSpan.textContent = details.authorEmail
      ? `${details.author} <${details.authorEmail}>`
      : details.author;
    authorLine.appendChild(hashSpan);
    authorLine.appendChild(authorSpan);

    const dateLine = document.createElement('div');
    dateLine.className = 'meta-date-line';
    dateLine.textContent = `on ${formatDetailDate(details.date)}`;

    el.commitMeta.appendChild(msgDiv);
    el.commitMeta.appendChild(authorLine);
    el.commitMeta.appendChild(dateLine);

    const listCommit = state.commits.find((c) => c.hash === details.hash);
    if (listCommit && listCommit.refs && listCommit.refs.length) {
      const branchesLine = document.createElement('div');
      branchesLine.className = 'meta-branches-line';
      branchesLine.textContent = `Refs: ${listCommit.refs.map((r) => r.name).join(', ')}`;
      el.commitMeta.appendChild(branchesLine);
    }
  }

  function openSelectedFileDiff(file) {
    if (!currentDetails || !file) {
      return;
    }
    vscode.postMessage({
      type: 'openCommitFileDiff',
      hash: currentDetails.hash,
      parents: currentDetails.parents,
      path: file.path,
      status: file.status,
      oldPath: file.oldPath,
    });
  }

  function openContextMenu(x, y, commit) {
    contextTargetCommit = commit;
    el.contextMenu.classList.remove('hidden');
    const rect = el.contextMenu.getBoundingClientRect();
    const left = Math.min(x, window.innerWidth - rect.width - 8);
    const top = Math.min(y, window.innerHeight - rect.height - 8);
    el.contextMenu.style.left = `${Math.max(4, left)}px`;
    el.contextMenu.style.top = `${Math.max(4, top)}px`;
  }

  function setupSplitter(splitterEl, targetEl, invert) {
    let startX = 0;
    let startWidth = 0;

    function onMove(ev) {
      const dx = ev.clientX - startX;
      const next = invert ? startWidth - dx : startWidth + dx;
      targetEl.style.width = `${Math.max(150, Math.min(560, next))}px`;
    }

    function onUp() {
      splitterEl.classList.remove('dragging');
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    }

    splitterEl.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      startX = ev.clientX;
      startWidth = targetEl.getBoundingClientRect().width;
      splitterEl.classList.add('dragging');
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  setupSplitter(el.splitterLeft, el.branchesPane, false);
  setupSplitter(el.splitterRight, el.detailsPane, true);

  el.branchFilterInput.addEventListener('input', () => renderBranchesTree());

  el.toggleBranchesBtn.addEventListener('click', () => {
    const hidden = el.branchesPane.classList.toggle('hidden');
    el.splitterLeft.classList.toggle('hidden', hidden);
    el.toggleBranchesBtn.classList.toggle('active', !hidden);
  });

  el.repoSelect.addEventListener('change', () => {
    vscode.postMessage({ type: 'selectRepo', repoRoot: el.repoSelect.value });
  });

  el.queryInput.addEventListener('input', () => emitFilterChange(false));
  el.userInput.addEventListener('input', () => emitFilterChange(false));
  el.pathInput.addEventListener('input', () => emitFilterChange(false));
  el.dateSelect.addEventListener('change', () => emitFilterChange(true));

  el.regexBtn.addEventListener('click', () => {
    state.isRegex = !state.isRegex;
    el.regexBtn.classList.toggle('active', state.isRegex);
    emitFilterChange(true);
  });

  el.caseBtn.addEventListener('click', () => {
    state.caseSensitive = !state.caseSensitive;
    el.caseBtn.classList.toggle('active', state.caseSensitive);
    emitFilterChange(true);
  });

  el.clearFiltersBtn.addEventListener('click', () => {
    state.selectedBranch = '__ALL__';
    state.isRegex = false;
    state.caseSensitive = false;
    el.regexBtn.classList.remove('active');
    el.caseBtn.classList.remove('active');
    el.branchFilterInput.value = '';
    el.queryInput.value = '';
    el.userInput.value = '';
    el.pathInput.value = '';
    el.dateSelect.value = 'all';
    renderBranchesTree();
    emitFilterChange(true);
  });

  el.refreshBtn.addEventListener('click', () => {
    showError('');
    vscode.postMessage({ type: 'refresh' });
  });

  el.showDiffBtn.addEventListener('click', () => {
    if (currentDetails && selectedFilePath) {
      const f = currentDetails.files.find((item) => item.path === selectedFilePath);
      if (f) {
        openSelectedFileDiff(f);
      }
    }
  });

  el.expandFilesBtn.addEventListener('click', () => {
    collapsedDirs.clear();
    if (currentDetails) {
      renderFilesTree(currentDetails);
    }
  });

  el.collapseFilesBtn.addEventListener('click', () => {
    collapsedDirs.clear();
    collapsedDirs.add('__ROOT__');
    if (currentDetails) {
      renderFilesTree(currentDetails);
    }
  });

  el.loadMoreBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'loadMore' });
  });

  el.contextMenu.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-action]');
    if (!btn || !contextTargetCommit) {
      return;
    }
    const action = btn.dataset.action;
    const target = contextTargetCommit;
    hideContextMenu();

    switch (action) {
      case 'cherryPick':
        vscode.postMessage({ type: 'cherryPick', hash: target.hash });
        break;
      case 'revertCommit':
        vscode.postMessage({ type: 'revertCommit', hash: target.hash });
        break;
      case 'resetToHere':
        vscode.postMessage({
          type: 'resetToHere',
          hash: target.hash,
          shortHash: target.shortHash,
        });
        break;
      case 'newBranchFromCommit':
        vscode.postMessage({
          type: 'newBranchFromCommit',
          hash: target.hash,
          shortHash: target.shortHash,
        });
        break;
      case 'newTagFromCommit':
        vscode.postMessage({
          type: 'newTagFromCommit',
          hash: target.hash,
          shortHash: target.shortHash,
        });
        break;
      case 'compareWithLocal':
        vscode.postMessage({
          type: 'compareWithLocal',
          hash: target.hash,
          shortHash: target.shortHash,
        });
        break;
      case 'copyHash':
        vscode.postMessage({ type: 'copyHash', hash: target.hash });
        break;
    }
  });

  document.addEventListener('click', (ev) => {
    if (!el.contextMenu.contains(ev.target)) {
      hideContextMenu();
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      hideContextMenu();
      return;
    }
    if (
      document.activeElement &&
      (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'SELECT')
    ) {
      return;
    }
    if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && state.commits.length) {
      ev.preventDefault();
      const idx = state.commits.findIndex((c) => c.hash === selectedHash);
      const delta = ev.key === 'ArrowDown' ? 1 : -1;
      const next =
        idx < 0 ? 0 : Math.max(0, Math.min(state.commits.length - 1, idx + delta));
      selectCommitHash(state.commits[next].hash);
      const selNode = el.commitsList.querySelector('.commit-row.selected');
      if (selNode) {
        selNode.scrollIntoView({ block: 'nearest' });
      }
    } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'd') {
      if (currentDetails && selectedFilePath) {
        const f = currentDetails.files.find((item) => item.path === selectedFilePath);
        if (f) {
          ev.preventDefault();
          openSelectedFileDiff(f);
        }
      }
    }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') {
      return;
    }
    switch (msg.type) {
      case 'state': {
        const p = msg.payload;
        state = {
          repos: p.repos || [],
          selectedRepoRoot: p.selectedRepoRoot,
          branchTree: p.branchTree,
          branchTrees: p.branchTrees || [],
          commits: p.commits || [],
          hasMore: !!p.hasMore,
          selectedBranch: p.selectedBranch || '__ALL__',
          query: p.query || '',
          isRegex: !!p.isRegex,
          caseSensitive: !!p.caseSensitive,
          user: p.user || '',
          date: p.date || 'all',
          path: p.path || '',
        };
        showError(p.error || '');
        el.regexBtn.classList.toggle('active', state.isRegex);
        el.caseBtn.classList.toggle('active', state.caseSensitive);
        renderRepos();
        renderBranchesTree();
        renderCommits();
        if (!state.commits.length) {
          renderCommitDetails(undefined);
        }
        break;
      }
      case 'appendCommits': {
        const incoming = msg.commits || [];
        const existing = new Set(state.commits.map((c) => c.hash));
        for (const c of incoming) {
          if (!existing.has(c.hash)) {
            state.commits.push(c);
          }
        }
        state.hasMore = !!msg.hasMore;
        renderCommits();
        break;
      }
      case 'commitDetails':
        renderCommitDetails(msg.details);
        break;
      case 'busy':
        if (msg.message) {
          el.busyMessage.textContent = msg.message;
        }
        el.busyOverlay.classList.toggle('hidden', !msg.busy);
        break;
      case 'error':
        showError(msg.message || 'Unknown error');
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
