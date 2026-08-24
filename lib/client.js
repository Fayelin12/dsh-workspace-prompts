// ============================================================================
// dsh-workspace-prompts —— Client 半（正式 DSH 插件，独立 npm 包，零构建）
// 与动态插件版的差异：
//   - window.__ModuleLoader__.load 打包格式（而非函数体 return {...}）
//   - const React = require("react")（而非沙箱全局 React）
//   - Client→Host RPC 用 connection.rpc.call（而非 host.call）
//   - 样式用 document.head.appendChild + ctx.effect（而非 styles.insert）
// ============================================================================
window.__ModuleLoader__.load({
  id: "dsh-workspace-prompts",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require("react");

    // 图标库是 web 壳的基础依赖，一般可用；但独立发布时若缺失，须降级为纯文字而非加载失败
    let primitives = null;
    try {
      primitives = require("@deepseek-ai/dsh-client-ui-primitives");
    } catch (_) {
      primitives = null;
    }

    // 按钮图标（思考/提示词语义）；图标库缺失时退回纯文字
    const PromptIcon = primitives != null && primitives.IconThinkOutline14 != null
      ? primitives.IconThinkOutline14
      : null;

    const inject = ["connection", "slots"];

    // --- 常量 ---
    const RPC_CHANNEL = '/workspace-prompts';
    const LIMITS = { maxTitleLen: 50, maxContentLen: 4000 };

    // --- 弹窗共享状态 ---
    // 入口按钮在 header（session scope），弹窗在 overlay（root scope），
    // 两个 Slot 树互不相通，通过本闭包内的状态与订阅通信。
    let dialogOpen = false;
    let dialogSessionId = null;
    const dialogListeners = new Set();

    function openDialog(sessionId) {
      dialogOpen = true;
      dialogSessionId = sessionId;
      dialogListeners.forEach((fn) => fn());
    }

    function closeDialog() {
      dialogOpen = false;
      dialogListeners.forEach((fn) => fn());
    }

    function subscribeDialog(fn) {
      dialogListeners.add(fn);
      return () => dialogListeners.delete(fn);
    }

    // 由 activeId 取条目标题；条目缺失（脏指针，理论不会发生）时兜底
    function activeTitle(items, activeId) {
      const hit = items.find((it) => it.id === activeId);
      return hit != null ? hit.title : '（已失效）';
    }

    // --- 样式（header action 统一风格 + 弹窗） ---
    const CSS = `
      .wsp-trigger{min-height:28px;color:var(--dsw-alias-label-tertiary);cursor:pointer;background:transparent;border:0;border-radius:6px;align-items:center;gap:3px;padding:3px 2px;font-size:12px;line-height:18px;display:inline-flex;}
      .wsp-trigger:hover,.wsp-trigger:focus-visible{color:var(--dsw-alias-label-secondary);}
      .wsp-overlay{position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:1000;pointer-events:auto;}
      .wsp-panel{background:#fff;color:#1f2328;border-radius:10px;width:560px;max-width:92vw;max-height:80vh;display:flex;flex-direction:column;box-shadow:0 10px 30px rgba(0,0,0,.25);overflow:hidden;}
      .wsp-head{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #e6e8eb;font-size:15px;font-weight:600;}
      .wsp-close{background:none;border:none;cursor:pointer;font-size:18px;line-height:1;color:#6b7280;padding:2px 6px;}
      .wsp-body{padding:16px 18px;overflow-y:auto;flex:1;}
      .wsp-active{font-size:12px;color:#6b7280;padding:0 0 10px;border-bottom:1px solid #eef0f2;margin-bottom:8px;}
      .wsp-item{display:flex;align-items:flex-start;gap:10px;padding:10px 0;border-bottom:1px solid #f0f1f3;}
      .wsp-item-main{flex:1;min-width:0;}
      .wsp-item-title{font-size:14px;font-weight:600;display:flex;align-items:center;gap:6px;}
      .wsp-badge{font-size:11px;color:#0a7d32;background:#e8f5ee;padding:1px 7px;border-radius:10px;font-weight:500;}
      .wsp-item-content{font-size:12.5px;color:#57606a;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;}
      .wsp-actions{display:flex;gap:6px;flex-shrink:0;}
      .wsp-btn{font-size:12px;padding:4px 10px;border-radius:6px;border:1px solid #d0d5da;background:#fff;cursor:pointer;color:#24292f;}
      .wsp-btn:hover{background:#f3f4f6;}
      .wsp-btn-primary{background:#1a7f37;border-color:#1a7f37;color:#fff;}
      .wsp-btn-primary:hover{background:#146b2e;}
      .wsp-btn-danger{color:#cf222e;border-color:#e0a3a8;}
      .wsp-btn:disabled{opacity:.5;cursor:not-allowed;}
      .wsp-empty{padding:32px 16px;text-align:center;color:#6b7280;font-size:13px;}
      .wsp-error{padding:16px;color:#cf222e;font-size:13px;}
      .wsp-form-row{margin-bottom:12px;}
      .wsp-label{display:block;font-size:12px;color:#57606a;margin-bottom:5px;}
      .wsp-input,.wsp-textarea{width:100%;box-sizing:border-box;border:1px solid #d0d5da;border-radius:6px;padding:7px 9px;font-size:13px;font-family:inherit;color:#1f2328;}
      .wsp-textarea{min-height:120px;resize:vertical;}
      .wsp-form-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:4px;}
      .wsp-foot{padding:10px 18px;border-top:1px solid #e6e8eb;font-size:11.5px;color:#6b7280;line-height:1.5;}
    `;

    function apply(ctx) {
      const slots = ctx.get('slots');
      const connection = ctx.get('connection');
      if (slots == null || connection == null) return;

      // Client→Host RPC 封装：解包 RpcResult（{ok,value}|{ok,false,error}），
      // 返回统一的 { ok, data, errorCode }，调用点无需再处理包装层。
      async function callRpc(endpoint, payload) {
        if (connection.rpc == null || typeof connection.rpc.call !== 'function') {
          return { ok: false, errorCode: 'INTERNAL' };
        }
        let r;
        try {
          r = await connection.rpc.call(RPC_CHANNEL, endpoint, payload);
        } catch (err) {
          return { ok: false, errorCode: 'INTERNAL' };
        }
        if (r != null && r.ok) {
          return { ok: true, data: r.value };
        }
        const code = (r != null && r.error != null && typeof r.error.code === 'string') ? r.error.code : 'INTERNAL';
        return { ok: false, errorCode: code };
      }

      // 样式注入 + 清理（正式插件用 document.head，替代动态插件的 styles.insert）
      const styleEl = document.createElement('style');
      styleEl.textContent = CSS;
      document.head.appendChild(styleEl);
      ctx.effect(() => () => {
        try { document.head.removeChild(styleEl); } catch (_) {}
      }, 'workspace-prompts: styles');

      // 订阅共享状态的 hook（仅用明确暴露的 useState/useEffect）
      function useDialogOpen() {
        const [open, setOpen] = React.useState(dialogOpen);
        React.useEffect(() => subscribeDialog(() => setOpen(dialogOpen)), []);
        return open;
      }

      // 错误码 → 用户可读文案（与 Host ERROR_MESSAGES 对应）
      function clientErrorText(code) {
        if (code === 'NO_WORKSPACE') return '当前会话不属于任何工作区';
        if (code === 'NOT_FOUND') return '提示词不存在或已被删除';
        if (code === 'LIMIT') return '提示词数量已达上限';
        if (code === 'REQUIRED') return '标题和内容不能为空';
        if (code === 'TOO_LONG') return '标题或内容超出长度限制';
        return '操作失败，请重试';
      }

      // 新建/编辑表单组件（item 为 null 表示新建）
      function FormView(props) {
        const item = props.item;
        const [title, setTitle] = React.useState(item != null ? item.title : '');
        const [content, setContent] = React.useState(item != null ? item.content : '');
        const [saving, setSaving] = React.useState(false);
        const [formError, setFormError] = React.useState('');

        async function submit() {
          if (title.trim() === '' || content.trim() === '') {
            setFormError('标题和内容不能为空');
            return;
          }
          setSaving(true);
          setFormError('');
          const payload = item != null ? { id: item.id, title, content } : { title, content };
          const res = await callRpc('save', { sessionId: dialogSessionId, item: payload });
          setSaving(false);
          if (res.ok) {
            props.onSaved();
          } else {
            setFormError(clientErrorText(res.errorCode));
          }
        }

        return React.createElement('div', null,
          React.createElement('div', { className: 'wsp-form-row' },
            React.createElement('label', { className: 'wsp-label' }, '标题 *'),
            React.createElement('input', {
              className: 'wsp-input',
              value: title,
              maxLength: LIMITS.maxTitleLen,
              placeholder: '如：技术方案评审',
              onChange: (e) => setTitle(e.target.value),
            }),
          ),
          React.createElement('div', { className: 'wsp-form-row' },
            React.createElement('label', { className: 'wsp-label' }, '内容 *'),
            React.createElement('textarea', {
              className: 'wsp-textarea',
              value: content,
              maxLength: LIMITS.maxContentLen,
              placeholder: '如：你是资深架构师，请从可行性、成本、风险三方面评审方案…',
              onChange: (e) => setContent(e.target.value),
            }),
          ),
          formError !== '' ? React.createElement('div', { className: 'wsp-error' }, formError) : null,
          React.createElement('div', { className: 'wsp-form-foot' },
            React.createElement('button', { className: 'wsp-btn', onClick: props.onCancel }, '取消'),
            React.createElement('button', { className: 'wsp-btn wsp-btn-primary', onClick: submit, disabled: saving }, saving ? '保存中…' : '保存'),
          ),
        );
      }

      // 删除确认组件
      function ConfirmDelete(props) {
        const item = props.item;
        const isActive = props.isActive;
        const [removing, setRemoving] = React.useState(false);

        async function confirm() {
          setRemoving(true);
          const res = await callRpc('remove', { sessionId: dialogSessionId, itemId: item.id });
          setRemoving(false);
          if (res.ok) {
            props.onRemoved();
          } else {
            props.onError(clientErrorText(res.errorCode));
          }
        }

        return React.createElement('div', null,
          React.createElement('p', { style: { fontSize: 14, margin: '0 0 8px' } },
            '确认删除「' + item.title + '」？删除后不可恢复。'),
          isActive ? React.createElement('p', { style: { fontSize: 13, color: '#cf222e', margin: '0 0 12px' } },
            '该提示词当前生效，删除后本工作区将不再注入提示词（已存在会话不受影响）。') : null,
          React.createElement('div', { className: 'wsp-form-foot' },
            React.createElement('button', { className: 'wsp-btn', onClick: props.onCancel }, '取消'),
            React.createElement('button', { className: 'wsp-btn wsp-btn-danger', onClick: confirm, disabled: removing }, removing ? '删除中…' : '确认删除'),
          ),
        );
      }

      // 主弹窗组件
      function WorkspacePromptDialog() {
        const open = useDialogOpen();
        const [data, setData] = React.useState(null);
        const [loading, setLoading] = React.useState(false);
        const [error, setError] = React.useState('');
        const [editing, setEditing] = React.useState(null);       // null | 'new' | { item }
        const [confirmDelete, setConfirmDelete] = React.useState(null); // item

        async function refresh() {
          setLoading(true);
          setError('');
          const res = await callRpc('list', { sessionId: dialogSessionId });
          setLoading(false);
          if (res.ok) {
            const data = res.data;
            setData({ workspaceTitle: data.workspaceTitle, activeId: data.activeId, items: data.items });
          } else {
            setError(clientErrorText(res.errorCode));
          }
        }

        // 设为生效（自动替换旧生效），成功后刷新列表
        async function handleActivate(itemId) {
          const res = await callRpc('activate', { sessionId: dialogSessionId, itemId });
          if (res.ok) refresh();
          else setError(clientErrorText(res.errorCode));
        }

        React.useEffect(() => {
          if (open) refresh();
        }, [open]);

        // Esc 关闭
        React.useEffect(() => {
          if (!open) return undefined;
          const onKey = (e) => { if (e.key === 'Escape') closeDialog(); };
          document.addEventListener('keydown', onKey);
          return () => document.removeEventListener('keydown', onKey);
        }, [open]);

        if (!open) return null;

        function renderBody() {
          if (loading) {
            return React.createElement('div', { className: 'wsp-empty' }, '加载中…');
          }
          if (error !== '') {
            return React.createElement('div', { className: 'wsp-error' }, error);
          }
          if (editing != null) {
            const item = editing === 'new' ? null : editing;
            return React.createElement(FormView, {
              item,
              onCancel: () => setEditing(null),
              onSaved: () => { setEditing(null); refresh(); },
            });
          }
          if (confirmDelete != null) {
            return React.createElement(ConfirmDelete, {
              item: confirmDelete,
              isActive: data != null && data.activeId === confirmDelete.id,
              onCancel: () => setConfirmDelete(null),
              onRemoved: () => { setConfirmDelete(null); refresh(); },
              onError: (msg) => { setConfirmDelete(null); setError(msg); },
            });
          }
          if (data == null) return null;

          const items = data.items;
          if (items.length === 0) {
            return React.createElement('div', { className: 'wsp-empty' }, '还没有工作区提示词，点击右上角「+ 新建提示词」创建第一条。');
          }

          return React.createElement('div', null,
            React.createElement('div', { className: 'wsp-active' },
              '当前生效：' + (data.activeId != null ? activeTitle(items, data.activeId) : '未设置')),
            items.map((it) => {
              const isActive = data.activeId === it.id;
              return React.createElement('div', { key: it.id, className: 'wsp-item' },
                React.createElement('div', { className: 'wsp-item-main' },
                  React.createElement('div', { className: 'wsp-item-title' },
                    it.title,
                    isActive ? React.createElement('span', { className: 'wsp-badge' }, '生效中') : null,
                  ),
                  React.createElement('div', { className: 'wsp-item-content' }, it.content),
                ),
                React.createElement('div', { className: 'wsp-actions' },
                  isActive
                    ? null
                    : React.createElement('button', {
                        className: 'wsp-btn wsp-btn-primary',
                        onClick: () => handleActivate(it.id),
                      }, '设为生效'),
                  React.createElement('button', { className: 'wsp-btn', onClick: () => setEditing(it) }, '编辑'),
                  React.createElement('button', { className: 'wsp-btn wsp-btn-danger', onClick: () => setConfirmDelete(it) }, '删除'),
                ),
              );
            }),
          );
        }

        return React.createElement('div', { className: 'wsp-overlay', onMouseDown: (e) => { if (e.target === e.currentTarget) closeDialog(); } },
          React.createElement('div', { className: 'wsp-panel', role: 'dialog', 'aria-label': '工作区提示词' },
            React.createElement('div', { className: 'wsp-head' },
              React.createElement('span', null,
                '工作区提示词',
                data != null && data.workspaceTitle != null ? ' · ' + data.workspaceTitle : ''),
              React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                React.createElement('button', { className: 'wsp-btn', onClick: () => setEditing('new') }, '+ 新建提示词'),
                React.createElement('button', { className: 'wsp-close', onClick: closeDialog, 'aria-label': '关闭' }, '✕'),
              ),
            ),
            React.createElement('div', { className: 'wsp-body' }, renderBody()),
            React.createElement('div', { className: 'wsp-foot' },
              '生效的提示词会在「新建会话」时固化进该会话，之后修改本配置不影响已存在的会话。'),
          ),
        );
      }

      // 会话头部入口按钮（复用 header action 统一样式）
      slots.inject('conversation.session.header.actions', () => slots.register(
        { name: 'conversation.session.header.actions', id: 'workspace-prompts', order: 40, label: '工作区提示词' },
        (props) => {
          const sessionId = props != null ? props.sessionId : undefined;
          return React.createElement('button', {
            type: 'button',
            className: 'wsp-trigger',
            onClick: () => { if (sessionId != null) openDialog(sessionId); },
            title: '管理工作区提示词',
          },
            PromptIcon != null ? React.createElement(PromptIcon, { size: 14 }) : null,
            '工作区提示词',
          );
        },
      ));

      // 注册弹窗到全屏浮层（order 取大值，盖在既有浮层之上）
      slots.inject('shell.overlay', () => slots.register(
        { name: 'shell.overlay', id: 'workspace-prompts', order: 200 },
        () => React.createElement(WorkspacePromptDialog),
      ));
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});
