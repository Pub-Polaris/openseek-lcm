/**
 * The settings page: source checkout, archive location, effective settings, maintenance.
 *
 * The page cannot read files or run git itself, so it asks the Host's
 * package-private routes (`GET` reports, `POST` moves or maintains).
 *
 * Maintenance results are returned as technical English key=value text. The
 * page now leads with a short localized explanation (what happened, how many
 * items remain, why a compact can legitimately reclaim 0 B) and keeps the raw
 * text available behind a disclosure.
 */
window.__ModuleLoader__.load({
  id: 'openseek-lcm',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const ROUTE = '/openseek-lcm/source';
    const MAINTENANCE_ROUTE = '/openseek-lcm/maintenance';
    const NS = 'openseek-lcm-source';

    const DICT = {
      en: {
        title: 'openseek-lcm: version, archive & maintenance',
        hint: 'Which checkout this plugin runs from, where its archive lives, and the maintenance you can run.',
        current: 'Current', restart: 'Applied. Restart DSH for it to take effect.',
        loading: 'Reading the checkout…', unavailable: 'Not running from a checkout, so there is nothing to switch.',
        failed: 'Could not apply.', uncommitted: 'uncommitted',
        localMode: 'Local checkout', githubMode: 'GitHub branch',
        localOnly: 'No local checkout here, so only the GitHub branch can be used.',
        noRepo: 'No checkout to read: this is an npm install. Set source.repoDir to a clone to switch branches locally; GitHub installs still work.',
        applying: 'Applying…', installs: 'installs from',
        archive: 'Archive',
        archivePath: 'Database', archiveDefault: 'default location', archiveCustom: 'custom location (profile storeDir)',
        archiveSize: 'Size', archiveVersion: 'Schema',
        archiveHint: 'The archive location comes from storeDir on the profile’s lcm row. To move it, stop DSH, use scripts/relocate-archive.mjs to copy and verify the database and update the config, then restart DSH.',
        configTitle: 'Effective settings',
        cfgCapture: 'Capture', cfgTools: 'Model tools (lcm_*)', cfgAuto: 'Automatic retrieval',
        cfgGrepScope: 'Default search scope', cfgArtifactFallback: 'Artifact body fallback',
        cfgRetention: 'Retention policy', cfgStale: 'stale sessions', cfgDeleted: 'deleted sessions', cfgOrphan: 'orphan blob grace',
        cfgDisabled: 'disabled', cfgDays: 'days', cfgOn: 'on', cfgOff: 'off',
        maint: 'Maintenance',
        maintIntro: 'The five actions are independent; run only the ones you need. All run in a background worker, one at a time, without blocking the Host. Preview never writes; switch to Apply to change anything (each click asks again).',
        previewMode: 'Preview (no writes)', applyMode: 'Apply (writes archive)',
        applyWarn: 'Apply mode: this really writes to or deletes from the archive. Every click is confirmed first.',
        run: 'Run', running: 'Running…', result: 'Result', rawOutput: 'Technical output (raw text)',
        riskSafe: 'read-only check', riskWrite: 'writes archive', riskDelete: 'deletes data',
        gcOptions: 'Orphan GC options', gcLimit: 'Max per run', gcLimitUnit: 'blobs',
        gcDrain: 'Drain all eligible (batched, max 5000)',
        gcOptionHint: 'Only blobs past the grace period are eligible. A newly found orphan is stamped first; its grace starts on that day.',
        doctor: 'Health check', reindex: 'Rebuild index', gc: 'Orphan blobs', compact: 'Compact', retention: 'Retention',
        doctorHint: 'Consistency check: FTS/base counts, orphan search rows, index shape, summary state. Apply repairs derived layers and runs a structural quick_check; missing base rows are only reported.',
        reindexHint: 'Force a full rebuild of the full-text index. Usually unnecessary: a rule change rebuilds automatically in the background after startup.',
        gcHint: 'Delete artifact blob bodies no message references any more, after the orphan grace period. Each run is capped (see options above).',
        compactHint: 'Prune prunable events (turn/start, turn/end, compaction/summary), then VACUUM and truncate WAL. The file only shrinks if actually deleted data freed pages; reclaimed is the net file-size change. Collect orphans or retention first.',
        retentionHint: 'Delete whole sessions (messages, summaries, artifacts, index rows) by age policy. Pinned sessions are kept. This is the real destructive step. Each session rule removes at most 20 per run, so a backlog needs repeated runs.',
        previewOnly: 'Preview mode — switch to Apply before anything is written.', applyConfirm: 'Apply for real? This writes to the archive:',
        gcNone: 'No orphan blobs are past the grace period.',
        gcPreview: 'Preview: {n} eligible orphan blob(s); showing the first {shown}; nothing deleted.',
        gcDeleted: 'Deleted {n} orphan blob(s) past the grace period.',
        gcRemaining: '{n} eligible orphan blob(s) remain.',
        gcStamped: 'Stamped {n} newly orphaned blob(s); their grace period starts today.',
        gcBatchNote: 'Deleted in {n} batches.',
        gcPreviewHint: 'Preview mode: switch to Apply to actually delete.',
        gcRemainHint: 'Click Orphan blobs again for the next batch, or enable “Drain all eligible”.',
        compactPreview: 'Preview: {n} prunable event(s) (turn/start, turn/end, compaction/summary); nothing changed.',
        compactApplied: 'Pruned {n} event(s); VACUUM {vacuum}; net file change {reclaimed}.',
        vacuumOk: 'succeeded', vacuumFailed: 'failed', vacuumSkipped: 'not run',
        walFailed: 'The WAL checkpoint did not truncate; see the raw output.',
        compactFreePages: 'Free pages: {before} → {after}.',
        compactZeroHint: 'A 0 B result is normal: VACUUM can only reclaim pages that already-deleted data freed. If you just ran orphan GC or retention, make sure the run was in Apply mode and actually deleted rows before compacting.',
        doctorEmpty: 'Archive is empty; nothing to check.',
        doctorOk: 'Health check: no findings.',
        doctorFindings: 'Health check found {n} finding(s); see the raw output below.',
        doctorRepaired: 'Health check repaired derived layers: {n} repair(s) applied.',
        doctorIntegrity: 'Structural quick_check: {v}',
        reindexDone: 'Full-text index rebuilt: {n} document(s).',
        reindexPreview: 'Preview: forced rebuild not run; switch to Apply to rebuild.',
        retentionPreview: 'Preview: would remove {s} stale session(s), {d} deleted session(s) and {b} orphan blob(s); nothing deleted. Each session rule is capped at 20 per run.',
        retentionApplied: 'Retention applied: {s} session(s) and {b} orphan blob(s) removed. Each session rule is capped at 20 per run.',
      },
      zh: {
        title: 'openseek-lcm：版本、归档与维护',
        hint: '这个插件当前从哪份代码运行、归档数据库在哪里，以及可以执行的维护。',
        current: '当前', restart: '已应用。重启 DSH 后生效。',
        loading: '正在读取检出…', unavailable: '不是在源码检出上运行，没有可切换的东西。',
        failed: '应用失败。', uncommitted: '项未提交',
        localMode: '本地仓库', githubMode: 'GitHub 分支',
        localOnly: '本机没有这个仓库的检出，只能用 GitHub 分支。',
        noRepo: '读不到检出：这是 npm 安装的副本。把 source.repoDir 指向一个克隆才能本地切分支；GitHub 安装仍然可用。',
        applying: '正在应用…', installs: '来源',
        archive: '归档',
        archivePath: '数据库', archiveDefault: '默认位置', archiveCustom: '自定义位置（profile 的 storeDir）',
        archiveSize: '文件大小', archiveVersion: '版本',
        archiveHint: '归档位置由 profile 里 - id: lcm 行的 storeDir 决定。要搬库：先停 DSH，用 scripts/relocate-archive.mjs 复制校验并更新配置，再重启 DSH。',
        configTitle: '当前生效的关键配置',
        cfgCapture: '归档捕获', cfgTools: '模型工具（lcm_*）', cfgAuto: '自动语义召回',
        cfgGrepScope: '默认检索范围', cfgArtifactFallback: 'artifact 正文兜底',
        cfgRetention: '保留策略', cfgStale: '陈旧会话', cfgDeleted: '已删除会话', cfgOrphan: '孤儿 blob 宽限',
        cfgDisabled: '未启用', cfgDays: '天', cfgOn: '开', cfgOff: '关',
        maint: '维护',
        maintIntro: '五个动作彼此独立，可按需单独运行。全部在后台 worker 执行，同一时间只跑一个，不会卡住 Host。预览不写入；需要改动时切到「执行」（每次点击前都会确认）。',
        previewMode: '预览（不写入）', applyMode: '执行（会写入归档）',
        applyWarn: '当前是执行模式：会真正写入或删除归档数据。每次点击前都会再确认一次。',
        run: '运行', running: '正在执行…', result: '结果', rawOutput: '技术输出（英文原文）',
        riskSafe: '只读检查', riskWrite: '会改库', riskDelete: '会删数据',
        gcOptions: '孤儿回收选项', gcLimit: '每次最多处理', gcLimitUnit: '个',
        gcDrain: '一次清空全部合格项（分批，最多 5000 个）',
        gcOptionHint: '只有超过宽限期的孤儿才合格。新发现的孤儿先打时间戳，宽限期从当天算。',
        doctor: '体检', reindex: '重建索引', gc: '回收孤儿 blob', compact: '压缩', retention: '保留策略',
        doctorHint: '一致性检查：FTS 与主表计数、孤儿索引行、索引形态、摘要状态。执行模式会修复派生层并跑 quick_check；主表缺失只报告，不编造。',
        reindexHint: '按当前索引规则强制重建全文索引。通常不用点：规则变更后下次启动会在后台自动重建一次。',
        gcHint: '删除已无消息引用的 artifact 正文，只删超过孤儿宽限期的条目。每次有数量上限（见上方选项）。',
        compactHint: '删除可剪的过程事件（turn/start、turn/end、compaction/summary），再 VACUUM 并截断 WAL。只有真正删掉的数据腾出了页，文件才会变小；reclaimed 是文件净变化。请先回收孤儿/执行保留策略，再压缩。',
        retentionHint: '按保留策略删除整天会话（消息、摘要、artifact、索引行）。pinned 会话不动。这是真正删数据的一步。每种会话规则每次最多处理 20 个，积压时需多次执行。',
        previewOnly: '仅预览 —— 切到「执行」才会真正改动。', applyConfirm: '确定执行？这会真正写入归档：',
        gcNone: '没有超过孤儿宽限期的可回收 blob。',
        gcPreview: '预览：当前有 {n} 个合格孤儿（只展示前 {shown} 个；尚未删除）。',
        gcDeleted: '已删除 {n} 个超过宽限期的孤儿 blob。',
        gcRemaining: '当前合格剩余 {n} 个。',
        gcStamped: '本次新标记 {n} 个新孤儿；它们的宽限期从今天开始。',
        gcBatchNote: '分 {n} 批删除。',
        gcPreviewHint: '当前是预览模式；想真正删除请切到「执行」。',
        gcRemainHint: '可再次点击「回收孤儿 blob」处理下一批，或勾选「一次清空全部合格项」。',
        compactPreview: '预览：当前有 {n} 个可剪事件（turn/start、turn/end、compaction/summary），尚未改动。',
        compactApplied: '已剪枝 {n} 个事件；VACUUM {vacuum}；文件净变化 {reclaimed}。',
        vacuumOk: '成功', vacuumFailed: '失败', vacuumSkipped: '未运行',
        walFailed: 'WAL 检查点未能截断，详见技术输出。',
        compactFreePages: '空闲页：{before} → {after}。',
        compactZeroHint: '净变化为 0 B 很正常：VACUUM 只能回收「已经被真正删除的数据」腾出的页。如果刚做了孤儿回收或保留策略，请确认那次是「执行」模式并真的删了数据，再压缩。',
        doctorEmpty: '归档为空，没有需要检查的内容。',
        doctorOk: '体检完成：未发现一致性问题。',
        doctorFindings: '体检发现 {n} 项问题，详见下方技术输出。',
        doctorRepaired: '体检并修复完成：应用了 {n} 项修复。',
        doctorIntegrity: '完整性 quick_check：{v}',
        reindexDone: '全文索引已重建：{n} 篇文档。',
        reindexPreview: '预览：强制重建索引尚未执行；切到「执行」才会重建。',
        retentionPreview: '预览：将删除 {s} 个陈旧会话、{d} 个已删除会话、{b} 个孤儿 blob；尚未删除。每种会话规则每次最多处理 20 个，积压时需多次执行。',
        retentionApplied: '保留策略已执行：删除 {s} 个会话、{b} 个孤儿 blob。每种会话规则每次最多处理 20 个，积压时需多次执行。',
      },
    };

    const STYLE = {
      page: { display: 'grid', gap: 10, maxWidth: 680, paddingTop: 4 },
      hint: { margin: 0, opacity: 0.65, fontSize: 13, lineHeight: 1.45 },
      now: { font: '13px ui-monospace, SFMono-Regular, Menlo, monospace', wordBreak: 'break-all' },
      section: { margin: '8px 0 0', fontSize: 14 },
      modes: { display: 'flex', gap: 6, flexWrap: 'wrap' },
      mode: { padding: '5px 10px', borderRadius: 999, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 12, cursor: 'pointer' },
      modeActive: { borderColor: 'currentColor', fontWeight: 600 },
      list: { display: 'grid', gap: 6 },
      row: { display: 'grid', gap: 2, textAlign: 'left', padding: '8px 10px', borderRadius: 8, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' },
      rowActive: { borderColor: 'currentColor', cursor: 'default' },
      rowBusy: { opacity: 0.55, cursor: 'progress' },
      name: { font: '600 13px ui-monospace, SFMono-Regular, Menlo, monospace' },
      summary: { opacity: 0.7, fontSize: 12 },
      note: { margin: 0, fontSize: 12 },
      failure: { margin: 0, fontSize: 12, color: '#c0392b' },
      warn: { margin: 0, fontSize: 12, color: '#b03a2e', lineHeight: 1.45 },
      kv: { display: 'grid', gap: 4, padding: '8px 10px', borderRadius: 8, border: '1px solid rgba(128,128,128,0.25)', fontSize: 12 },
      kvRow: { display: 'grid', gridTemplateColumns: '112px 1fr', gap: 8 },
      kvLabel: { opacity: 0.65 },
      kvValue: { font: '12px ui-monospace, SFMono-Regular, Menlo, monospace', wordBreak: 'break-all' },
      segmented: { display: 'inline-flex', border: '1px solid rgba(128,128,128,0.35)', borderRadius: 8, overflow: 'hidden', width: 'fit-content' },
      segBtn: { padding: '6px 12px', border: 0, background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 12, cursor: 'pointer' },
      segActive: { background: 'rgba(128,128,128,0.16)', fontWeight: 600 },
      segDanger: { background: 'rgba(192,57,43,0.14)', color: '#b03a2e', fontWeight: 600 },
      options: { display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 },
      select: { marginLeft: 4, padding: '2px 4px', font: 'inherit' },
      check: { display: 'inline-flex', gap: 5, alignItems: 'center', cursor: 'pointer' },
      actions: { display: 'grid', gap: 6 },
      actionRow: { display: 'grid', gridTemplateColumns: '1fr auto', gap: 10, alignItems: 'start', padding: '8px 10px', borderRadius: 8, border: '1px solid rgba(128,128,128,0.3)' },
      actionText: { display: 'grid', gap: 3 },
      actionHead: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' },
      actionName: { fontSize: 13 },
      actionHint: { margin: 0, fontSize: 12, opacity: 0.75, lineHeight: 1.45 },
      risk: { fontSize: 11, opacity: 0.8 },
      riskDelete: { color: '#b03a2e' },
      runBtn: { padding: '5px 10px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 12, cursor: 'pointer' },
      resultBox: { display: 'grid', gap: 6 },
      resultTitle: { fontSize: 12, fontWeight: 600 },
      summaryBox: { display: 'grid', gap: 3, padding: '8px 10px', borderRadius: 8, border: '1px solid rgba(128,128,128,0.3)', fontSize: 12, lineHeight: 1.5 },
      summaryLine: { margin: 0 },
      details: { fontSize: 12 },
      detailsSummary: { cursor: 'pointer', opacity: 0.75, fontSize: 12 },
      output: { margin: '6px 0 0', padding: '8px 10px', borderRadius: 8, border: '1px solid rgba(128,128,128,0.35)', font: '12px ui-monospace, SFMono-Regular, Menlo, monospace', whiteSpace: 'pre-wrap', maxHeight: 260, overflow: 'auto' },
    };

    let translate = function (key) { return key; };
    const FALLBACK_DICT = DICT.zh;
    function safeTranslate(key) {
      const text = translate(key);
      if (text !== key) return text;
      return FALLBACK_DICT[key] || key;
    }
    function fill(template, vars) {
      return String(template).replace(/\{(\w+)\}/g, function (match, key) {
        return vars[key] !== undefined ? vars[key] : match;
      });
    }
    function fmtBytes(value) {
      const n = Number(value) || 0;
      if (n < 1024) return `${n} B`;
      if (n < 1048576) return `${(n / 1024).toFixed(1)} KiB`;
      if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MiB`;
      return `${(n / 1073741824).toFixed(2)} GiB`;
    }
    function numField(text, name) {
      const match = new RegExp(`^${name}=(\\d+)\\s*$`, 'm').exec(text);
      return match ? match[1] : undefined;
    }
    function textField(text, name) {
      const match = new RegExp(`^${name}=(.*)$`, 'm').exec(text);
      return match ? match[1].trim() : undefined;
    }

    /** Turn the raw English maintenance report into a short localized summary. */
    function explainMaintenance(action, text, applied, t) {
      const lines = [];
      if (typeof text !== 'string') return lines;
      if (action === 'gc') {
        const remaining = numField(text, 'eligible_remaining');
        const stamped = numField(text, 'stamped_orphans');
        const batches = numField(text, 'batches');
        const deleted = /^Deleted (\d+) orphaned/m.exec(text);
        const previewing = /^Previewing (\d+) orphaned/m.exec(text);
        const none = /^No orphaned artifact blobs/m.test(text);
        if (none) lines.push(t('gcNone'));
        else if (deleted) lines.push(fill(t('gcDeleted'), { n: deleted[1] }));
        else if (previewing) lines.push(fill(t('gcPreview'), { n: previewing[1], shown: Math.min(20, Number(previewing[1])) }));
        if (batches) lines.push(fill(t('gcBatchNote'), { n: batches }));
        if (remaining !== undefined) lines.push(fill(t('gcRemaining'), { n: remaining }));
        if (stamped && stamped !== '0') lines.push(fill(t('gcStamped'), { n: stamped }));
        if (!applied && !none) lines.push(t('gcPreviewHint'));
        else if (remaining !== undefined && remaining !== '0') lines.push(t('gcRemainHint'));
      } else if (action === 'compact') {
        if (/Preview only/.test(text)) {
          lines.push(fill(t('compactPreview'), { n: numField(text, 'prunable_events') ?? '?' }));
        } else {
          const reclaimed = textField(text, 'reclaimed');
          const vacuum = textField(text, 'vacuum');
          const vacuumState = vacuum === 'ok' ? t('vacuumOk') : vacuum === undefined ? t('vacuumSkipped') : t('vacuumFailed');
          lines.push(fill(t('compactApplied'), {
            n: numField(text, 'pruned_events') ?? '?', reclaimed: reclaimed ?? '?', vacuum: vacuumState,
          }));
          const before = numField(text, 'free_pages_before');
          const after = numField(text, 'free_pages_after');
          if (before !== undefined && after !== undefined) lines.push(fill(t('compactFreePages'), { before, after }));
          if (reclaimed === '0 B' && vacuum === 'ok') lines.push(t('compactZeroHint'));
          const wal = textField(text, 'wal_checkpoint');
          if (wal !== undefined && wal !== 'truncate') lines.push(t('walFailed'));
        }
      } else if (action === 'doctor') {
        if (/Archive is empty/.test(text)) lines.push(t('doctorEmpty'));
        else {
          const repairs = numField(text, 'repairs_applied');
          const findingCount = numField(text, 'findings');
          if (/^findings=none$/m.test(text)) lines.push(t('doctorOk'));
          else if (findingCount !== undefined && findingCount !== '0') lines.push(fill(t('doctorFindings'), { n: findingCount }));
          if (repairs !== undefined && repairs !== '0') lines.push(fill(t('doctorRepaired'), { n: repairs }));
        }
        const integrity = textField(text, 'integrity');
        if (integrity) lines.push(fill(t('doctorIntegrity'), { v: integrity }));
      } else if (action === 'reindex') {
        const docs = numField(text, 'fts_rebuilt');
        if (docs !== undefined) lines.push(fill(t('reindexDone'), { n: docs }));
        else if (/reindex=requested/.test(text)) lines.push(t('reindexPreview'));
      } else if (action === 'retention') {
        const sessions = numField(text, 'pruned_sessions');
        if (sessions !== undefined) lines.push(fill(t('retentionApplied'), { s: sessions, b: numField(text, 'pruned_blobs') ?? '0' }));
        else if (/^policy_/m.test(text)) {
          const count = (kind) => {
            const match = new RegExp(`^Would prune (\\d+) ${kind}`, 'm').exec(text);
            return match ? match[1] : '0';
          };
          lines.push(fill(t('retentionPreview'), {
            s: count('stale-session'), d: count('deleted-session'), b: count('orphaned'),
          }));
        }
      }
      return lines;
    }

    function SourcePage() {
      const t = safeTranslate;
      const [state, setState] = React.useState({ phase: 'loading' });
      const ACTIONS = ['doctor', 'reindex', 'gc', 'compact', 'retention'];
      const RISK = { doctor: 'riskSafe', reindex: 'riskWrite', gc: 'riskDelete', compact: 'riskWrite', retention: 'riskDelete' };

      async function reload() {
        const response = await fetch(ROUTE, { headers: { accept: 'application/json' } });
        return response.json();
      }

      async function runAction(action) {
        const applyMode = state.applyMode === true;
        const drain = action === 'gc' && state.gcDrain === true;
        if (applyMode) {
          const label = drain ? `${t(action)} · ${t('gcDrain')}` : t(action);
          const ask = typeof window !== 'undefined' && typeof window.confirm === 'function'
            ? window.confirm(`${t('applyConfirm')} ${label}`)
            : true;
          if (!ask) return;
        }
        setState(function (previous) {
          return Object.assign({}, previous, { running: action, output: null, lastAction: null, lastApplied: false, resultError: false });
        });
        try {
          const body = { action, apply: applyMode };
          if (action === 'gc') {
            body.limit = state.gcLimit || 50;
            body.drain = drain;
          }
          const response = await fetch(MAINTENANCE_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          const result = await response.json();
          if (!result || result.ok !== true) {
            setState(function (previous) {
              return Object.assign({}, previous, {
                running: null,
                output: (result && result.reason) || t('failed'),
                lastAction: action,
                lastApplied: applyMode,
                resultError: true,
              });
            });
            return;
          }
          setState(function (previous) {
            return Object.assign({}, previous, {
              running: null,
              output: result.text,
              lastAction: action,
              lastApplied: applyMode,
              resultError: false,
            });
          });
        } catch (error) {
          setState(function (previous) {
            return Object.assign({}, previous, {
              running: null,
              output: String((error && error.message) || error),
              lastAction: action,
              lastApplied: applyMode,
              resultError: true,
            });
          });
        }
      }

      React.useEffect(function () {
        let alive = true;
        reload().then(function (source) {
          if (!alive) return;
          setState(source && source.ok
            ? { phase: 'ready', source: source, busy: null, failure: null, switched: false }
            : { phase: 'unavailable', reason: source && source.reason });
        }).catch(function () {
          if (alive) setState({ phase: 'unavailable' });
        });
        return function () { alive = false; };
      }, []);

      async function apply(mode, branch) {
        setState(function (previous) { return Object.assign({}, previous, { busy: branch, failure: null }); });
        try {
          const response = await fetch(ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: mode, branch: branch }),
          });
          const result = await response.json();
          if (!result || result.ok !== true) {
            setState(function (previous) {
              return Object.assign({}, previous, {
                busy: null,
                failure: (result && result.reason) || (result && result.change && result.change.error && result.change.error.code) || t('failed'),
              });
            });
            return;
          }
          const source = await reload();
          setState(function (previous) {
            return Object.assign({}, previous, { phase: 'ready', source: source, busy: null, failure: null, applied: true, mode: mode });
          });
        } catch (error) {
          setState(function (previous) {
            return Object.assign({}, previous, { busy: null, failure: String((error && error.message) || error) });
          });
        }
      }

      if (state.phase === 'loading') return h('p', { style: STYLE.hint }, t('loading'));
      if (state.phase !== 'ready') {
        const detail = state.reason ? ` (${state.reason})` : '';
        return h('p', { style: STYLE.hint }, `${t('unavailable')}${detail}`);
      }

      const source = state.source;
      const branches = Array.isArray(source.branches) ? source.branches : [];
      const modes = Array.isArray(source.modes) ? source.modes : [];
      const dirty = Array.isArray(source.dirty) ? source.dirty.length : 0;
      const checkout = source.checkout === true;
      const mode = state.mode || (source.mode === 'github' ? 'github' : 'local');
      const canSwitch = checkout;
      const version = source.version ? ` · v${source.version}` : '';
      const specLabel = source.spec ? `${source.spec}${version}` : '';
      const where = checkout
        ? `${source.branch} @ ${source.sha}${dirty > 0 ? ` · ${dirty} ${t('uncommitted')}` : ''}${version}`
        : String(specLabel || source.reason || '');
      const applyMode = state.applyMode === true;
      const archive = source.archive;
      const cfg = source.config;
      const summary = state.lastAction && state.output
        ? explainMaintenance(state.lastAction, state.output, state.lastApplied === true, t)
        : [];
      const days = function (value) { return value === null || value === undefined ? t('cfgDisabled') : `${value} ${t('cfgDays')}`; };
      const kv = function (label, value, key) {
        return h('div', { key: key || label, style: STYLE.kvRow },
          h('span', { style: STYLE.kvLabel }, label),
          h('span', { style: STYLE.kvValue }, value));
      };

      return h('div', { style: STYLE.page },
        h('h2', { style: { margin: 0, fontSize: 15 } }, t('title')),
        h('p', { style: STYLE.hint }, t('hint')),
        h('div', { style: STYLE.now }, `${t('current')}: ${where}`),
        specLabel ? h('p', { style: STYLE.hint }, `${t('installs')}: ${specLabel}`) : null,
        h('div', { style: STYLE.modes }, modes.map(function (entry) {
          const selected = entry.id === mode;
          const disabled = !canSwitch;
          return h('button', {
            key: entry.id, type: 'button', disabled: disabled, title: entry.summary,
            style: Object.assign({}, STYLE.mode, selected ? STYLE.modeActive : null, disabled ? STYLE.rowBusy : null),
            onClick: function () { setState(function (previous) { return Object.assign({}, previous, { mode: entry.id, failure: null }); }); },
          }, entry.id === 'local' ? t('localMode') : t('githubMode'));
        })),
        !checkout ? h('p', { style: STYLE.hint }, source.repoConfigured ? t('localOnly') : t('noRepo')) : null,
        h('div', { style: STYLE.list }, branches.map(function (entry) {
          const active = checkout && entry.name === source.branch;
          const busy = state.busy === entry.name;
          const ref = `${entry.version ? `  v${entry.version}` : ''}${entry.sha ? `  ${entry.dirty ? '*' : ''}${entry.sha}` : ''}`;
          return h('button', {
            key: entry.name, type: 'button', disabled: busy || !canSwitch,
            style: Object.assign({}, STYLE.row, active ? STYLE.rowActive : null, busy ? STYLE.rowBusy : null),
            onClick: function () { apply(mode, entry.name); },
          },
            h('span', { style: STYLE.name }, `${active ? `${entry.name}  ✓` : entry.name}${ref}`),
            h('span', { style: STYLE.summary }, entry.summary));
        })),
        state.busy ? h('p', { style: STYLE.note }, t('applying')) : null,
        state.applied ? h('p', { style: STYLE.note }, t('restart')) : null,
        state.failure ? h('p', { style: STYLE.failure }, state.failure) : null,

        h('h3', { style: STYLE.section }, t('archive')),
        archive ? h('div', { style: STYLE.kv },
          kv(t('archivePath'), `${archive.path} (${archive.isDefault ? t('archiveDefault') : t('archiveCustom')})`),
          kv(t('archiveSize'), `${fmtBytes(archive.totalBytes)}  [db ${fmtBytes(archive.dbBytes)} · WAL ${fmtBytes(archive.walBytes)} · SHM ${fmtBytes(archive.shmBytes)}]`),
          kv(t('archiveVersion'), `schema v${archive.schemaVersion ?? '?'} · index v${archive.searchIndexVersion ?? '?'}`)) : null,
        h('p', { style: STYLE.hint }, t('archiveHint')),
        archive && archive.openError ? h('p', { style: STYLE.failure }, archive.openError) : null,
        cfg ? h('details', { style: STYLE.details },
          h('summary', { style: STYLE.detailsSummary }, t('configTitle')),
          h('div', { style: STYLE.kv },
            kv(t('cfgCapture'), cfg.captureEnabled ? t('cfgOn') : t('cfgOff')),
            kv(t('cfgTools'), cfg.toolsEnabled ? t('cfgOn') : t('cfgOff')),
            kv(t('cfgAuto'), cfg.automaticRetrieval ? t('cfgOn') : t('cfgOff')),
            kv(t('cfgGrepScope'), String(cfg.grepScope)),
            kv(t('cfgArtifactFallback'), String(cfg.artifactFallback)),
            kv(t('cfgRetention'), `${t('cfgStale')}=${days(cfg.staleSessionDays)} · ${t('cfgDeleted')}=${days(cfg.deletedSessionDays)} · ${t('cfgOrphan')}=${days(cfg.orphanBlobDays)}`))) : null,

        h('h3', { style: STYLE.section }, t('maint')),
        h('p', { style: STYLE.hint }, t('maintIntro')),
        h('div', { style: STYLE.segmented },
          h('button', {
            type: 'button', style: Object.assign({}, STYLE.segBtn, !applyMode ? STYLE.segActive : null),
            onClick: function () { setState(function (previous) { return Object.assign({}, previous, { applyMode: false }); }); },
          }, t('previewMode')),
          h('button', {
            type: 'button', style: Object.assign({}, STYLE.segBtn, applyMode ? STYLE.segDanger : null),
            onClick: function () { setState(function (previous) { return Object.assign({}, previous, { applyMode: true }); }); },
          }, t('applyMode'))),
        h('p', { style: applyMode ? STYLE.warn : STYLE.hint }, applyMode ? t('applyWarn') : t('previewOnly')),
        h('div', { style: STYLE.options },
          h('span', null, t('gcOptions')),
          h('label', null, t('gcLimit'),
            h('select', {
              style: STYLE.select, value: state.gcLimit ?? 50, disabled: state.gcDrain === true,
              onChange: function (event) { setState(function (previous) { return Object.assign({}, previous, { gcLimit: Number(event.target.value) }); }); },
              }, [20, 50].map(function (n) { return h('option', { key: n, value: n }, String(n)); })),
              h('span', null, ` ${t('gcLimitUnit')}`)),
          h('label', { style: STYLE.check },
            h('input', {
              type: 'checkbox', checked: state.gcDrain === true,
              onChange: function (event) { setState(function (previous) { return Object.assign({}, previous, { gcDrain: event.target.checked }); }); },
            }), t('gcDrain'))),
        h('p', { style: STYLE.hint }, t('gcOptionHint')),
        h('div', { style: STYLE.actions }, ACTIONS.map(function (action) {
          const busy = state.running === action;
          const riskKey = RISK[action];
          return h('div', { key: action, style: STYLE.actionRow },
            h('div', { style: STYLE.actionText },
              h('div', { style: STYLE.actionHead },
                h('strong', { style: STYLE.actionName }, t(action)),
                h('span', { style: Object.assign({}, STYLE.risk, riskKey === 'riskDelete' ? STYLE.riskDelete : null) }, t(riskKey))),
              h('p', { style: STYLE.actionHint }, t(`${action}Hint`))),
            h('button', {
              type: 'button', disabled: state.running !== null && state.running !== undefined,
              style: Object.assign({}, STYLE.runBtn, busy ? STYLE.rowBusy : null),
              onClick: function () { runAction(action); },
            }, busy ? t('running') : t('run')));
        })),

        state.output ? h('div', { style: STYLE.resultBox },
          h('div', { style: STYLE.resultTitle },
            `${t('result')}${state.lastAction ? ` · ${t(state.lastAction)}` : ''}${state.lastAction ? ` · ${state.lastApplied ? t('applyMode') : t('previewMode')}` : ''}`),
          summary.length > 0 && !state.resultError
            ? h('div', { style: STYLE.summaryBox }, summary.map(function (line, index) { return h('p', { key: index, style: STYLE.summaryLine }, line); }))
            : null,
          summary.length > 0 && !state.resultError
            ? h('details', { style: STYLE.details },
                h('summary', { style: STYLE.detailsSummary }, t('rawOutput')),
                h('pre', { style: STYLE.output }, state.output))
            : h('pre', { style: STYLE.output }, state.output)) : null,
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        try {
          [['en', DICT.en], ['en-US', DICT.en], ['zh', DICT.zh], ['zh-CN', DICT.zh], ['zh-Hans', DICT.zh], ['zh-Hans-CN', DICT.zh]]
            .forEach(function (entry) { ctx.locale.register(NS, entry[0], entry[1]); });
          translate = ctx.locale.bind(NS);
        } catch {
          // The page still works with key-shaped text rather than failing to mount.
        }
        ctx.effect(function () {
          return ctx.slots.inject('settings.section', function () {
            return ctx.slots.register({
              name: 'settings.section', id: 'openseek-lcm-source', order: 70,
              label: function () { return safeTranslate('title'); },
            }, SourcePage);
          });
        }, 'openseek-lcm: source settings page');
      },
    };
  },
});
