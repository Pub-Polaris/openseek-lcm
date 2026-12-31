/**
 * The settings page: which checkout this plugin is running from.
 *
 * The desktop profile links this repository, so the branch in the working tree *is*
 * the installed code. The page cannot read git itself, so it asks the Host's
 * package-private route (`GET` reports, `POST` moves) -- the same split the other
 * hand-written settings pages in this deployment use.
 *
 * Switching never takes effect in place: the Cordis loader keeps the module
 * generation it first imported, so the page says so instead of pretending.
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
        title: 'openseek-lcm branches',
        hint: 'Which checkout this plugin runs from.',
        current: 'Current',
        restart: 'Applied. Restart DSH for it to take effect.',
        loading: 'Reading the checkout…',
        unavailable: 'Not running from a checkout, so there is nothing to switch.',
        failed: 'Could not apply.',
        uncommitted: 'uncommitted',
        source: 'Source',
        localMode: 'Local checkout',
        githubMode: 'GitHub branch',
        localOnly: 'No local checkout here, so only the GitHub branch can be used.',
        noRepo:
          'No checkout to read: this is an npm install. Set source.repoDir to a clone to switch branches locally; GitHub installs still work.',
        applying: 'Applying…',
        installs: 'installs from',
        maint: 'Maintenance',
      maintHint: 'Order: doctor → reindex → gc → retention → compact (only the last returns space to disk).',
      doctorHint: 'Read-only check: index drift, orphan rows, stale derived state.',
      reindexHint: 'Rebuild the full-text index with the current rules. Slow, but safe.',
      gcHint: 'Drop artifact bodies no message references any more.',
      retentionHint: 'Prune sessions by age. Their text stops being searchable.',
      compactHint: 'Trim prunable events and VACUUM. The only step that shrinks the file.',
        preview: 'Preview',
        apply: 'Apply',
        doctor: 'Health check',
        reindex: 'Rebuild index',
        gc: 'Orphan blobs',
        compact: 'Compact',
        retention: 'Retention',
        running: 'Running…',
        previewOnly: 'Preview only — switch to Apply to change anything.',
        applyConfirm: 'Apply for real? This writes to the archive:',
      },
      zh: {
        title: 'openseek-lcm版本分支',
        hint: '这个插件当前从哪份代码运行。',
        current: '当前',
        restart: '已应用。重启 DSH 后生效。',
        loading: '正在读取检出…',
        unavailable: '不是在源码检出上运行，没有可切换的东西。',
        failed: '应用失败。',
        uncommitted: '项未提交',
        source: '安装来源',
        localMode: '本地仓库',
        githubMode: 'GitHub 分支',
        localOnly: '本机没有这个仓库的检出，只能用 GitHub 分支。',
        noRepo: '读不到检出：这是 npm 安装的副本。把 source.repoDir 指向一个克隆才能本地切分支；GitHub 安装仍然可用。',
        applying: '正在应用…',
        installs: '来源',
        maint: '维护',
      maintHint: '顺序：体检 → 重建索引 → 回收孤儿 → 保留策略 → 压缩（只有最后一步把空间还给磁盘）。',
      doctorHint: '只读检查：索引漂移、孤儿行、派生层是否过期。',
      reindexHint: '按当前规则重建全文索引。慢，但安全。',
      gcHint: '删掉已无消息引用的 artifact 正文。',
      retentionHint: '按天龄清理陈旧会话 —— 之后搜不到它们的原文。',
      compactHint: '剪掉可剪事件并 VACUUM。唯一能让文件变小的步骤。',
        preview: '预览',
        apply: '执行',
        doctor: '体检',
        reindex: '重建索引',
        gc: '回收孤儿 blob',
        compact: '压缩',
        retention: '保留策略',
        running: '正在执行…',
        previewOnly: '仅预览 —— 切到「执行」才会真正改动。',
        applyConfirm: '确定执行？这会真正写入归档：',
      },
    };

    const STYLE = {
      page: { display: 'grid', gap: 10, maxWidth: 560, paddingTop: 4 },
      hint: { margin: 0, opacity: 0.65, fontSize: 13 },
      now: { font: '13px ui-monospace, SFMono-Regular, Menlo, monospace' },
      modes: { display: 'flex', gap: 6, flexWrap: 'wrap' },
      mode: {
        padding: '5px 10px',
        borderRadius: 999,
        border: '1px solid rgba(128,128,128,0.35)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
      modeActive: { borderColor: 'currentColor', fontWeight: 600 },
      list: { display: 'grid', gap: 6 },
      row: {
        display: 'grid',
        gap: 2,
        textAlign: 'left',
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid rgba(128,128,128,0.35)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        cursor: 'pointer',
      },
      rowActive: { borderColor: 'currentColor', cursor: 'default' },
      rowBusy: { opacity: 0.55, cursor: 'progress' },
      name: { font: '600 13px ui-monospace, SFMono-Regular, Menlo, monospace' },
      summary: { opacity: 0.7, fontSize: 12 },
      note: { margin: 0, fontSize: 12 },
      failure: { margin: 0, fontSize: 12, color: '#c0392b' },
      toolbar: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' },
      applyOn: { borderColor: '#c0392b', fontWeight: 600 },
      output: {
        margin: 0,
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid rgba(128,128,128,0.35)',
        font: '12px ui-monospace, SFMono-Regular, Menlo, monospace',
        whiteSpace: 'pre-wrap',
        maxHeight: 260,
        overflow: 'auto',
      },
    };

    let translate = function (key) {
      return key;
    };

    // Locale lookup can miss (an active locale whose fallback chain never reaches
    // our registered tags); then the registry hands back the raw key. Fall back to
    // the Chinese dictionary so the UI never shows `title` / `unavailable`.
    const FALLBACK_DICT = DICT.zh;
    function safeTranslate(key) {
      const text = translate(key);
      if (text !== key) return text;
      return FALLBACK_DICT[key] || key;
    }

    function SourcePage() {
      const t = safeTranslate;
      const [state, setState] = React.useState({ phase: 'loading' });
      const ACTIONS = ['doctor', 'reindex', 'gc', 'compact', 'retention'];

      async function reload() {
        const response = await fetch(ROUTE, { headers: { accept: 'application/json' } });
        return response.json();
      }

      // Housekeeping runs on the Host, through the same guard as the source route.
      // `apply` is the only thing that separates a preview from a change, so the
      // mode is visible next to the buttons rather than hidden in a checkbox.
      async function runAction(action) {
        const applyMode = state.applyMode === true;
        if (applyMode) {
          // "Apply" writes to the archive. Ask once, naming the action, before
          // anything is sent; cancelling must leave the page exactly as it was.
          const ask =
            typeof window !== 'undefined' && typeof window.confirm === 'function'
              ? window.confirm(`${t('applyConfirm')} ${t(action)}`)
              : true;
          if (!ask) return;
        }
        setState(function (previous) {
          return Object.assign({}, previous, { running: action, output: null });
        });
        try {
          const response = await fetch(MAINTENANCE_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: action, apply: applyMode }),
          });
          const result = await response.json();
          if (!result || result.ok !== true) {
            setState(function (previous) {
              return Object.assign({}, previous, {
                running: null,
                output: (result && result.reason) || t('failed'),
              });
            });
            return;
          }
          setState(function (previous) {
            return Object.assign({}, previous, { running: null, output: result.text });
          });
        } catch (error) {
          setState(function (previous) {
            return Object.assign({}, previous, {
              running: null,
              output: String((error && error.message) || error),
            });
          });
        }
      }

      React.useEffect(function () {
        let alive = true;
        reload()
          .then(function (source) {
            if (!alive) return;
            setState(source && source.ok
              ? { phase: 'ready', source: source, busy: null, failure: null, switched: false }
              : { phase: 'unavailable', reason: source && source.reason });
          })
          .catch(function () {
            if (alive) setState({ phase: 'unavailable' });
          });
        return function () {
          alive = false;
        };
      }, []);

      async function apply(mode, branch) {
        setState(function (previous) {
          return Object.assign({}, previous, { busy: branch, failure: null });
        });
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
                failure:
                  (result && result.reason) ||
                  (result && result.change && result.change.error && result.change.error.code) ||
                  t('failed'),
              });
            });
            return;
          }
          // The route reads the checkout live, so a reload already reflects it; a
          // GitHub install reports `restart-required` and the note covers that.
          const source = await reload();
          // Keep the maintenance state: switching a branch should not silently
          // flip the housekeeping buttons back to preview or drop the last output.
          setState(function (previous) {
            return Object.assign({}, previous, {
              phase: 'ready',
              source: source,
              busy: null,
              failure: null,
              applied: true,
              mode: mode,
            });
          });
        } catch (error) {
          setState(function (previous) {
            return Object.assign({}, previous, {
              busy: null,
              failure: String((error && error.message) || error),
            });
          });
        }
      }

      if (state.phase === 'loading') {
        return h('p', { style: STYLE.hint }, t('loading'));
      }
      if (state.phase !== 'ready') {
        // A refused request (403) is not 'no checkout': show what the host said.
        const detail = state.reason ? ` (${state.reason})` : '';
        return h('p', { style: STYLE.hint }, `${t('unavailable')}${detail}`);
      }

      const source = state.source;
      const branches = Array.isArray(source.branches) ? source.branches : [];
      const modes = Array.isArray(source.modes) ? source.modes : [];
      const dirty = Array.isArray(source.dirty) ? source.dirty.length : 0;
      const checkout = source.checkout === true;
      const mode = state.mode || (source.mode === 'github' ? 'github' : 'local');
      // Without a checkout there is nothing to switch: the server resolves branch
      // heads with git against the clone (see checkInstallable). Leaving the branch
      // rows clickable only produced a 409 after the click. Both modes are therefore
      // disabled, which is what the `noRepo` hint above the list already says.
      const canSwitch = checkout;
      // The spec alone does not say which build that is: `#dev` moves, and a linked
      // checkout reports the branch instead. The installed version is what the user
      // can compare against a release, so it rides along with both.
      const version = source.version ? ` · v${source.version}` : '';
      const specLabel = source.spec ? `${source.spec}${version}` : '';
      const where = checkout
        ? `${source.branch} @ ${source.sha}${dirty > 0 ? ` · ${dirty} ${t('uncommitted')}` : ''}${version}`
        : String(specLabel || source.reason || '');

      return h(
        'div',
        { style: STYLE.page },
        h('h2', { style: { margin: 0, fontSize: 15 } }, t('title')),
        h('p', { style: STYLE.hint }, t('hint')),
        h('div', { style: STYLE.now }, `${t('current')}: ${where}`),
        specLabel ? h('p', { style: STYLE.hint }, `${t('installs')}: ${specLabel}`) : null,
        h(
          'div',
          { style: STYLE.modes },
          modes.map(function (entry) {
            const selected = entry.id === mode;
            // Neither mode can act without a checkout: local switches the clone, github
            // resolves heads through git against the same clone.
            const disabled = !canSwitch;
            return h(
              'button',
              {
                key: entry.id,
                type: 'button',
                disabled: disabled,
                title: entry.summary,
                style: Object.assign(
                  {},
                  STYLE.mode,
                  selected ? STYLE.modeActive : null,
                  disabled ? STYLE.rowBusy : null,
                ),
                onClick: function () {
                  setState(function (previous) {
                    return Object.assign({}, previous, { mode: entry.id, failure: null });
                  });
                },
              },
              entry.id === 'local' ? t('localMode') : t('githubMode'),
            );
          }),
        ),
        !checkout ? h('p', { style: STYLE.hint }, source.repoConfigured ? t('localOnly') : t('noRepo')) : null,
        h(
          'div',
          { style: STYLE.list },
          branches.map(function (entry) {
            const active = checkout && entry.name === source.branch;
            const busy = state.busy === entry.name;
            // `name  v0.3.1  9a2cf0a`, and a dirty checkout prefixes the hash so the
            // row says "this is not a commit you can point at".
            const ref = `${entry.version ? `  v${entry.version}` : ''}${
              entry.sha ? `  ${entry.dirty ? '*' : ''}${entry.sha}` : ''
            }`;
            return h(
              'button',
              {
                key: entry.name,
                type: 'button',
                disabled: busy || !canSwitch,
                style: Object.assign({}, STYLE.row, active ? STYLE.rowActive : null, busy ? STYLE.rowBusy : null),
                onClick: function () {
                  apply(mode, entry.name);
                },
              },
              h('span', { style: STYLE.name }, `${active ? `${entry.name}  ✓` : entry.name}${ref}`),
              h('span', { style: STYLE.summary }, entry.summary),
            );
          }),
        ),
        state.busy ? h('p', { style: STYLE.note }, t('applying')) : null,
        state.applied ? h('p', { style: STYLE.note }, t('restart')) : null,
        state.failure ? h('p', { style: STYLE.failure }, state.failure) : null,
        h('h3', { style: { margin: '6px 0 0', fontSize: 14 } }, t('maint')),
        h('p', { style: STYLE.note }, t('maintHint')),
        h(
          'div',
          { style: STYLE.toolbar },
          h(
            'button',
            {
              key: '__mode__',
              type: 'button',
              style: Object.assign({}, STYLE.mode, state.applyMode ? STYLE.applyOn : null),
              title: t('previewOnly'),
              onClick: function () {
                setState(function (previous) {
                  return Object.assign({}, previous, { applyMode: previous.applyMode !== true });
                });
              },
            },
            state.applyMode ? t('apply') : t('preview'),
          ),
          ACTIONS.map(function (action) {
            return h(
              'button',
              {
                key: action,
                type: 'button',
                disabled: state.running !== null && state.running !== undefined,
                style: Object.assign(
                  {},
                  STYLE.mode,
                  state.running === action ? STYLE.rowBusy : null,
                ),
                title: t(`${action}Hint`),
                onClick: function () {
                  runAction(action);
                },
              },
              state.running === action ? t('running') : t(action),
            );
          }),
        ),
        state.output ? h('pre', { style: STYLE.output }, state.output) : null,
        state.applyMode ? null : h('p', { style: STYLE.hint }, t('previewOnly')),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        try {
          // The shell's active locale is a BCP-47 tag (`zh-CN`, `en-US`, …);
          // registering only the bare `zh`/`en` left `bind` with no match and the
          // nav rendered the raw keys ("title"). Register the aliases too.
          [
            ['en', DICT.en],
            ['en-US', DICT.en],
            ['zh', DICT.zh],
            ['zh-CN', DICT.zh],
            ['zh-Hans', DICT.zh],
            ['zh-Hans-CN', DICT.zh],
          ].forEach(function (entry) {
            ctx.locale.register(NS, entry[0], entry[1]);
          });
          translate = ctx.locale.bind(NS);
        } catch {
          // The page still works with key-shaped text rather than failing to mount.
        }

        ctx.effect(function () {
          return ctx.slots.inject('settings.section', function () {
            return ctx.slots.register(
              {
                name: 'settings.section',
                id: 'openseek-lcm-source',
                order: 70,
                label: function () {
                  return safeTranslate('title');
                },
              },
              SourcePage,
            );
          });
        }, 'openseek-lcm: source settings page');
      },
    };
  },
});
