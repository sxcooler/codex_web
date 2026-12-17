import {useId, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import type {GitCommand, GitPreview, GitResult} from '../server/git/contracts.ts';
import type {GitControls} from './gitControls.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import './gitChanges.css';

type Mode = 'commit' | 'amend' | 'push' | 'upstream' | 'recovery';
type Review = {command: GitCommand; preview: GitPreview};
type Draft = {subject: string; body: string; expanded: boolean};
const blankDraft: Draft = {subject: '', body: '', expanded: false};

function useCopy() {
  const {locale} = useLocale();
  return (zh: string, en: string) => locale === 'zh-CN' ? zh : en;
}

function draftFrom(message: string): Draft {
  const [subject, ...rest] = message.trimEnd().split(/\r?\n/);
  if (rest[0] === '') rest.shift();
  const body = rest.join('\n');
  return {subject, body, expanded: !!body};
}

function messageFrom(draft: Draft) {
  return draft.subject.trim() + (draft.body.trim() ? '\n\n' + draft.body.trimEnd() : '');
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function ChangeDialog({title, close, busy, children}: {title: string; close: () => void; busy: boolean; children: ReactNode}) {
  const copy = useCopy(), id = useId(), dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    element.showModal();
    return () => {
      element.close();
      if (opener?.isConnected) opener.focus({preventScroll: true});
    };
  }, []);
  return createPortal(<dialog ref={dialog} className="git-change-dialog" aria-labelledby={id} aria-busy={busy}
    onCancel={event => {event.preventDefault(); if (!busy) close();}}>
    <header><h2 id={id}>{title}</h2><button type="button" autoFocus onClick={close} disabled={busy}>
      {copy('关闭', 'Close')}
    </button></header>
    {children}
  </dialog>, document.body);
}

function ReviewContent({preview, action}: {preview: GitPreview; action: GitCommand['action']}) {
  const copy = useCopy();
  const [view, setView] = useState<'diff' | 'originalDiff' | 'combinedDiff'>('diff');
  const diff = preview[view];
  return <div className="git-change-review">
    {preview.detail && action !== 'restore' && <p className="git-change-detail"><code>{preview.detail}</code></p>}
    {!!preview.outgoing?.length && <details open>
      <summary>{preview.outgoing.length >= 100 ? copy('前 100 条待发布提交', 'First 100 commits to publish') : copy('待发布提交', 'Commits to publish')}</summary>
      <ul className="git-change-list">{preview.outgoing.map(item => <li key={item.id}><code>{item.id.slice(0, 8)}</code> {item.subject}</li>)}</ul>
    </details>}
    {!!preview.files?.length && <details>
      <summary>{copy(`${preview.files.length} 个受影响文件`, `${preview.files.length} affected ${preview.files.length === 1 ? 'file' : 'files'}`)}</summary>
      <ul className="git-change-list">{preview.files.slice(0, 100).map(file => <li key={file}><code>{file}</code></li>)}</ul>
      {preview.files.length > 100 && <p className="muted">{copy('列表显示前 100 个文件。', 'Showing the first 100 files.')}</p>}
    </details>}
    {action === 'amend' && <div className="git-change-actions" role="group" aria-label={copy('修订差异', 'Amend diffs')}>
      <button type="button" aria-pressed={view === 'originalDiff'} onClick={() => setView('originalDiff')}>{copy('原提交', 'Original')}</button>
      <button type="button" aria-pressed={view === 'diff'} onClick={() => setView('diff')}>{copy('本次追加', 'Staged additions')}</button>
      <button type="button" aria-pressed={view === 'combinedDiff'} onClick={() => setView('combinedDiff')}>{copy('完整结果', 'Combined result')}</button>
    </div>}
    {diff ? <pre tabIndex={0} aria-label={copy('差异', 'Diff')}>{diff}</pre>
      : action === 'amend' && <p className="muted">{copy('这个比较没有文件差异。', 'No file changes in this comparison.')}</p>}
  </div>;
}

function useReview(controls: GitControls) {
  const [review, setReview] = useState<Review>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const reset = () => {setReview(undefined); setError('');};
  const inspect = async (command: GitCommand) => {
    setWorking(true);
    reset();
    try {
      setReview({command, preview: await controls.preview(command)});
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setWorking(false);
    }
  };
  const perform = async (onSuccess: (result: GitResult) => void) => {
    if (!review?.preview.token) return;
    setWorking(true);
    setError('');
    try {
      const result = await controls.execute(review.command, review.preview.token);
      setReview(undefined);
      if (result.status && result.status !== 'success') {
        setError(result.message ?? result.status);
        return;
      }
      onSuccess(result);
    } catch (failure) {
      setReview(undefined);
      setError(errorMessage(failure));
    } finally {
      setWorking(false);
    }
  };
  return {review, busy: working || controls.busy, error, setError, reset, inspect, perform};
}

function Problem({error}: {error: string}) {
  return error ? <p className="notice error git-change-problem" role="alert">{error}</p> : null;
}

function CommitEditor({controls, mode, draft, update, close, committed}: {
  controls: GitControls; mode: 'commit' | 'amend'; draft: Draft; update: (draft: Draft) => void;
  close: () => void; committed: (head?: string, push?: boolean) => void;
}) {
  const copy = useCopy(), flow = useReview(controls);
  const [suggestion, setSuggestion] = useState<{text: string; version: string; draft: string}>();
  const state = controls.state;
  const latestState = useRef(state);
  latestState.current = state;
  const paths = state.files.filter(file => file.worktree.trim()).map(file => file.path);
  const staged = state.files.filter(file => file.index.trim() && file.index !== '?').length;
  const message = messageFrom(draft);
  const amend = mode === 'amend';
  const reviewedAction = flow.review?.command.action;
  const ai = state.ai;
  const aiAvailable = !!ai && staged > 0 && !state.restrictedStaged;
  const valid = state.writable && !flow.busy && !state.restrictedStaged && !state.progress && !state.conflicts.length && !state.restrictedConflicts;
  const commitLabel = copy(`提交 ${staged} 个文件`, `Commit ${staged} ${staged === 1 ? 'file' : 'files'}`);
  const canCommit = valid && !!draft.subject.trim() && message.length <= 12_000 && (amend || staged > 0);
  const change = (next: Draft) => {flow.reset(); update(next);};
  const stageAll = () => {
    void flow.inspect({action: 'stage', paths: [...new Set(paths)]});
  };
  const generate = () => {
    const command: GitCommand = {action: 'generate'};
    if (controls.model) command.model = controls.model;
    void flow.inspect(command);
  };
  const putSuggestion = (replace: boolean) => {
    if (!suggestion) return;
    const next = replace || !draft.subject
      ? draftFrom(suggestion.text)
      : {...draft, body: [draft.body, suggestion.text].filter(Boolean).join('\n\n'), expanded: true};
    if (messageFrom(next).length > 12_000) {
      flow.setError(copy('说明超过 12,000 字符。', 'The message exceeds 12,000 characters.'));
      return;
    }
    change(next);
    setSuggestion(undefined);
  };
  const submit = () => {
    const original = draftFrom(state.message);
    const unchanged = amend && original.subject === draft.subject && original.body === draft.body;
    void flow.inspect({action: mode, message: unchanged ? state.message : message});
  };
  return <ChangeDialog title={amend ? copy('修订最近一次提交', 'Amend latest commit') : copy('提交暂存改动', 'Commit staged changes')} close={close} busy={flow.busy}>
    <p className="git-change-detail"><code>{state.branch}</code> · {controls.repository || copy('主仓库', 'Main repository')}</p>
    <div className="git-change-fields">
      <label>{copy('标题', 'Subject')}<input value={draft.subject} maxLength={12_000} disabled={flow.busy}
        onChange={event => change({...draft, subject: event.target.value})}/></label>
      <label className="git-change-checkbox"><input type="checkbox" checked={draft.expanded} disabled={flow.busy}
        onChange={event => update({...draft, expanded: event.target.checked})}/>{copy('编辑正文', 'Edit message body')}</label>
      {draft.expanded && <label>{copy('正文', 'Body')}<textarea rows={4} value={draft.body} maxLength={12_000} disabled={flow.busy}
        onChange={event => change({...draft, body: event.target.value})}/></label>}
    </div>
    {amend && <p className="muted">{copy(`将替换 ${state.head.slice(0, 8)}，并先保存恢复点。未暂存改动留在工作区。`,
      `Replaces ${state.head.slice(0, 8)} after saving a recovery point. Unstaged changes stay in the worktree.`)}</p>}
    {state.restrictedStaged > 0 && <p className="notice" role="status">{copy(`另有 ${state.restrictedStaged} 项受限改动已暂存，请在本机处理后刷新。`,
      `${state.restrictedStaged} restricted changes are staged. Handle them in a terminal and refresh.`)}</p>}
    {!amend && !staged && <p className="muted">{copy('暂存区为空。', 'The index is empty.')}</p>}
    {!aiAvailable && !amend && staged > 0 && !ai && <p className="muted">{copy('当前会话没有独立的提交说明生成能力。', 'This session has no independent commit-message generator.')}</p>}
    {suggestion && <div className="git-change-suggestion">
      <pre>{suggestion.text}</pre>
      {(suggestion.draft !== message || suggestion.version !== state.version) && <p className="notice" role="status">
        {copy('生成后暂存快照或说明已变化，请核对建议。', 'The staged snapshot or message changed. Review the suggestion before applying it.')}
      </p>}
      <div className="git-change-actions">
        <button type="button" onClick={() => putSuggestion(true)} disabled={flow.busy}>{copy('替换说明', 'Replace message')}</button>
        <button type="button" onClick={() => putSuggestion(false)} disabled={flow.busy}>{copy('插入说明', 'Insert into message')}</button>
      </div>
    </div>}
    {flow.review && <section>
      {reviewedAction === 'generate' && <p>
        {copy('将以下可见暂存文本发送到', 'Send the visible staged text below to')} <strong>{ai?.agent} {controls.model ?? ai?.model}</strong>
        {copy('。最多 24,000 字节，排除二进制、受限和未暂存内容。', '. Up to 24,000 bytes. Binary, restricted, and unstaged content is excluded.')}
      </p>}
      <ReviewContent preview={flow.review.preview} action={reviewedAction!}/>
    </section>}
    <Problem error={flow.error}/>
    <div className="git-change-actions git-change-footer">
      {flow.review ? <>
        <button type="button" onClick={flow.reset} disabled={flow.busy}>{copy('返回', 'Back')}</button>
        {reviewedAction === 'stage' && <button type="button" className="primary" disabled={!valid}
          onClick={() => void flow.perform(() => undefined)}>{copy('确认暂存', 'Confirm stage')}</button>}
        {reviewedAction === 'generate' && <button type="button" className="primary" disabled={!valid}
          onClick={() => {
            const version = latestState.current.version;
            void flow.perform(result => {
              if (result.message) setSuggestion({text: result.message, version, draft: message});
              else flow.setError(copy('未生成提交说明。', 'No commit message was generated.'));
            });
          }}>{copy('生成建议', 'Generate suggestion')}</button>}
        {(reviewedAction === 'commit' || reviewedAction === 'amend') && <>
          <button type="button" className="primary" disabled={!canCommit} onClick={() => void flow.perform(result => committed(result.head))}>
            {amend ? copy(`修订 ${state.head.slice(0, 8)}`, `Amend ${state.head.slice(0, 8)}`) : commitLabel}
          </button>
          {!amend && state.remotes.length > 0 && <button type="button" disabled={!canCommit}
            onClick={() => void flow.perform(result => committed(result.head, true))}>{copy('提交并推送', 'Commit and push')}</button>}
        </>}
      </> : <>
        {!amend && !staged && paths.length > 0 && <button type="button" disabled={!valid} onClick={stageAll}>
          {copy('暂存全部可见文件', 'Stage all visible files')}
        </button>}
        {!amend && staged > 0 && controls.addToChat && <button type="button" disabled={!valid} onClick={()=>{
          const repository=controls.repository?JSON.stringify(controls.repository):copy('主仓库','Main repository');
          const base=state.head||copy('空树','empty tree');
          close();
          controls.addToChat?.(copy(`请审查 ${repository} 暂存区相对 ${base} 的改动，并建议如何拆分提交。`,
            `Review the staged changes in ${repository} against ${base} and suggest how to split the commits.`));
        }}>{copy('添加到会话','Add to chat')}</button>}
        {aiAvailable && <button type="button" disabled={!valid} onClick={generate}>{copy('AI 草稿', 'AI draft')}</button>}
        <button type="button" className="primary" disabled={!canCommit} onClick={submit}>{copy('审查改动', 'Review changes')}</button>
      </>}
    </div>
  </ChangeDialog>;
}

function PublishDialog({controls, mode, close, localHead}: {controls: GitControls; mode: 'push' | 'upstream'; close: () => void; localHead?: string}) {
  const copy = useCopy(), flow = useReview(controls), {state} = controls;
  const remoteBranches = state.refs.filter(ref => ref.ref.startsWith('refs/remotes/') && !ref.ref.endsWith('/HEAD'));
  const [remote, setRemote] = useState(state.upstreamRemote ?? state.remotes[0] ?? '');
  const [destination, setDestination] = useState(state.upstreamRemoteRef?.slice('refs/heads/'.length) || state.branch);
  const [upstream, setUpstream] = useState(state.upstreamRef ?? remoteBranches[0]?.ref ?? '');
  const [track, setTrack] = useState(!state.upstreamRef);
  const push = mode === 'push';
  const sameUpstream = remote === state.upstreamRemote && `refs/heads/${destination.trim()}` === state.upstreamRemoteRef;
  const valid = state.writable && !flow.busy && !state.progress;
  const submit = () => {
    const command: GitCommand = push ? {action: 'push', ref: `refs/heads/${destination.trim()}`, remote, track} : {action: 'upstream', ref: upstream};
    void flow.inspect(command);
  };
  return <ChangeDialog title={push ? copy('推送预览', 'Push review') : copy('设置上游', 'Set upstream')} close={close} busy={flow.busy}>
    <p className="git-change-detail"><code>{state.branch}</code> · {controls.repository || copy('主仓库', 'Main repository')}</p>
    {localHead && <p className="notice" role="status">{copy(`已创建本地提交 ${localHead.slice(0, 8)}。`, `Local commit ${localHead.slice(0, 8)} was created.`)}</p>}
    <div className="git-change-fields">
      {push ? <>
        <label>{copy('远端', 'Remote')}<select value={remote} disabled={flow.busy} onChange={event => {
          const next = event.target.value;
          setRemote(next);
          setDestination(next === state.upstreamRemote && state.upstreamRemoteRef
            ? state.upstreamRemoteRef.slice('refs/heads/'.length) : state.branch);
          flow.reset();
        }}>{state.remotes.map(name => <option key={name}>{name}</option>)}</select></label>
        <label>{copy('目标分支', 'Destination branch')}<input value={destination} disabled={flow.busy}
          onChange={event => {setDestination(event.target.value); flow.reset();}}/></label>
        <label className="git-change-checkbox"><input type="checkbox" checked={track} disabled={flow.busy}
          onChange={event => {setTrack(event.target.checked); flow.reset();}}/>{copy('推送后设为上游', 'Set as upstream after push')}</label>
      </> : <label>{copy('远端跟踪分支', 'Remote-tracking branch')}<select value={upstream} disabled={flow.busy}
        onChange={event => {setUpstream(event.target.value); flow.reset();}}>
        {remoteBranches.map(ref => <option key={ref.ref} value={ref.ref}>{ref.ref.slice('refs/remotes/'.length)}</option>)}
      </select></label>}
    </div>
    {push && !flow.review && sameUpstream && state.fetchedAt && <p className="muted">
      {copy(`本地记录 ↓${state.behind ?? '?'} ↑${state.ahead ?? '?'} · 上次获取 ${new Date(state.fetchedAt).toLocaleString()}`,
        `Local record ↓${state.behind ?? '?'} ↑${state.ahead ?? '?'} · Fetched ${new Date(state.fetchedAt).toLocaleString()}`)}
    </p>}
    {push && !flow.review && <p className="muted">{copy('核对将连接所选远端，检查真实目标和待发布提交。',
      'Checking contacts the selected remote to verify its current branch and the commits to publish.')}</p>}
    {flow.review && <>
      {push && <p className="muted">{flow.review.preview.base
        ? copy(`远端目标已核对。当前提交 ${flow.review.preview.base.slice(0, 8)}。`, `Verified destination at ${flow.review.preview.base.slice(0, 8)}.`)
        : copy('远端还没有这个分支。确认后将创建分支。', 'The destination does not exist. Confirm to create it.')}</p>}
      <ReviewContent preview={flow.review.preview} action={mode}/>
    </>}
    <Problem error={flow.error}/>
    <div className="git-change-actions git-change-footer">
      {flow.review ? <>
        <button type="button" disabled={flow.busy} onClick={flow.reset}>{copy('返回', 'Back')}</button>
        <button type="button" className="primary" disabled={!valid} onClick={() => void flow.perform(close)}>
          {push ? copy('确认推送', 'Confirm push') : copy('确认设置', 'Confirm upstream')}
        </button>
      </> : <button type="button" className="primary" disabled={!valid || (push ? !remote || !destination.trim() : !upstream)}
        onClick={submit}>{push ? copy('核对远端', 'Check remote') : copy('预览设置', 'Review upstream')}</button>}
    </div>
  </ChangeDialog>;
}

function RecoveryDialog({controls, close}: {controls: GitControls; close: () => void}) {
  const copy = useCopy(), flow = useReview(controls), {state} = controls;
  const [id, setId] = useState(state.recovery[0]?.id ?? '');
  const [name, setName] = useState('');
  const selected = state.recovery.find(record => record.id === id);
  const valid = !!selected && state.writable && !flow.busy;
  return <ChangeDialog title={copy('恢复点', 'Recovery points')} close={close} busy={flow.busy}>
    <div className="git-change-fields">
      <label>{copy('恢复点', 'Recovery point')}<select disabled={flow.busy} value={id} onChange={event => {setId(event.target.value); flow.reset();}}>
        {state.recovery.map(record => <option key={record.id} value={record.id}>
          {record.head.slice(0, 8)} · {record.action} · {new Date(record.created).toLocaleString()}
        </option>)}
      </select></label>
      <label>{copy('恢复分支名称', 'Recovery branch name')}<input disabled={flow.busy} value={name}
        onChange={event => {setName(event.target.value); flow.reset();}}/></label>
    </div>
    <p className="muted">{copy('恢复操作从所选提交创建分支。', 'Recovery creates a branch at the selected commit.')}</p>
    {flow.review && <ReviewContent preview={flow.review.preview} action={flow.review.command.action}/>}
    <Problem error={flow.error}/>
    <div className="git-change-actions git-change-footer">
      {flow.review ? <>
        <button type="button" onClick={flow.reset} disabled={flow.busy}>{copy('返回', 'Back')}</button>
        <button type="button" className={flow.review.command.action === 'clearRecovery' ? 'danger' : 'primary'} disabled={!valid}
          onClick={() => void flow.perform(close)}>
          {flow.review.command.action === 'clearRecovery' ? copy('确认清除恢复点', 'Confirm remove recovery point') : copy('创建恢复分支', 'Create recovery branch')}
        </button>
      </> : <>
        <button type="button" className="danger" disabled={!valid} onClick={() => void flow.inspect({action: 'clearRecovery', ref: id})}>
          {copy('清除恢复点', 'Remove point')}
        </button>
        <button type="button" className="primary" disabled={!valid || !name.trim()}
          onClick={() => void flow.inspect({action: 'recover', ref: id, name: name.trim()})}>{copy('预览恢复', 'Review recovery')}</button>
      </>}
    </div>
  </ChangeDialog>;
}

export function GitCommitControls({controls}: {controls: GitControls}) {
  return <CommitControls key={`${controls.state.identity}\0${controls.state.branch}`} controls={controls}/>;
}

function CommitControls({controls}: {controls: GitControls}) {
  const copy = useCopy(), {state, busy} = controls;
  const [mode, setMode] = useState<Mode>();
  const [commitDraft, setCommitDraft] = useState(blankDraft);
  const [amendDraft, setAmendDraft] = useState<Draft>();
  const [localHead, setLocalHead] = useState('');
  const count = state.files.filter(file => file.index.trim() && file.index !== '?').length;
  const locked = !state.writable || busy || !!state.progress || !!state.conflicts.length || !!state.restrictedConflicts;
  const close = () => {setMode(undefined); setLocalHead('');};
  const committed = (head?: string, push?: boolean) => {
    setCommitDraft(blankDraft);
    setAmendDraft(undefined);
    if (push && head) {
      setLocalHead(head);
      setMode('push');
    } else close();
  };
  if (!state.writable) return null;
  return <>
    <div className="git-change-actions git-commit-toolbar">
      <button type="button" disabled={locked || !state.branch} onClick={() => setMode('commit')}>
        {copy(`提交 ${count}`, `Commit ${count}`)}
      </button>
      <button type="button" disabled={locked || !state.head || state.protected || !!state.restrictedStaged}
        title={state.protected ? copy('受保护分支禁止修订。', 'Amend is disabled on this protected branch.') : undefined}
        onClick={() => {setAmendDraft(amendDraft ?? draftFrom(state.message)); setMode('amend');}}>{copy('修订', 'Amend')}</button>
      <button type="button" disabled={locked || !state.head || !state.branch || !state.remotes.length}
        onClick={() => setMode('push')}>{copy('推送', 'Push')}</button>
      {state.refs.some(ref => ref.ref.startsWith('refs/remotes/') && !ref.ref.endsWith('/HEAD')) &&
        <button type="button" disabled={locked || !state.head || !state.branch} onClick={() => setMode('upstream')}>{copy('上游', 'Upstream')}</button>}
      {state.recovery.length > 0 && <button type="button" disabled={locked} onClick={() => setMode('recovery')}>
        {copy('恢复点', 'Recovery')}
      </button>}
    </div>
    {(mode === 'commit' || mode === 'amend') && <CommitEditor controls={controls} mode={mode} close={close} committed={committed}
      draft={mode === 'amend' ? amendDraft ?? blankDraft : commitDraft} update={mode === 'amend' ? setAmendDraft : setCommitDraft}/>}
    {(mode === 'push' || mode === 'upstream') && <PublishDialog controls={controls} mode={mode} close={close} localHead={localHead}/>}
    {mode === 'recovery' && <RecoveryDialog controls={controls} close={close}/>}
  </>;
}

export function GitDiffActions({controls, path, staged, hunks}: {controls: GitControls; path: string; staged: boolean; hunks: number}) {
  const copy = useCopy();
  const [mode, setMode] = useState<'block' | 'restore'>();
  const [block, setBlock] = useState(1);
  const flow = useReview(controls);
  const {state} = controls;
  const file = state.files.find(file => file.path === path && (staged ? file.index.trim() && file.index !== '?' : file.worktree.trim()));
  const canWrite = state.writable && !flow.busy && !state.progress && !state.conflicts.length && !state.restrictedConflicts;
  const canHunk = !!file && !!hunks && !file.originalPath && (staged ? file.index : file.worktree) === 'M';
  const canRestore = !staged && /^[MDT]$/.test(file?.worktree ?? '');
  const blockLabel = staged ? copy('取消暂存块', 'Unstage block') : copy('暂存块', 'Stage block');
  const restoreLabel = copy('放弃工作区改动', 'Discard worktree changes');
  const close = () => {setMode(undefined); flow.reset();};
  const add = async (hunk?: number) => {
    const filename = JSON.stringify(path);
    const repository = controls.repository ? JSON.stringify(controls.repository) : copy('主仓库', 'Main repository');
    const base = staged ? state.head || copy('空树', 'empty tree') : copy('暂存区', 'index');
    const target = staged ? copy('暂存区', 'index') : copy('工作区', 'worktree');
    const blockText = hunk ? copy(`差异块 ${hunk}。`, ` Diff block ${hunk}.`) : '';
    const ref = copy(`请审查 Git 差异。仓库 ${repository}，文件 ${filename}，比较 ${base} → ${target}。`,
      `Review the Git diff for ${filename} in ${repository}, comparing ${base} → ${target}.`) + blockText;
    try {
      if (controls.addToChat) {
        if (!mode) controls.addToChat(ref);
        else {
          const insert = controls.addToChat;
          close();
          requestAnimationFrame(() => insert(ref));
        }
      } else await navigator.clipboard.writeText(ref);
    } catch (failure) {
      flow.setError(errorMessage(failure));
    }
  };
  return <>
    <div className="git-change-actions git-diff-actions">
      {canHunk && state.writable && <button type="button" disabled={!canWrite} onClick={() => {flow.reset(); setBlock(1); setMode('block');}}>{blockLabel}</button>}
      {canRestore && state.writable && <button type="button" className="danger" disabled={!canWrite} onClick={() => {
        setMode('restore');
        void flow.inspect({action: 'restore', paths: [path]});
      }}>{copy('放弃修改', 'Discard changes')}</button>}
      {file && <button type="button" onClick={() => void add()}>{controls.addToChat ? copy('添加到会话', 'Add to chat') : copy('复制引用', 'Copy reference')}</button>}
    </div>
    {mode ? <ChangeDialog title={mode === 'block' ? blockLabel : restoreLabel} close={close} busy={flow.busy}>
      <p className="git-change-detail"><code>{path}</code></p>
      {mode === 'block' ? <div className="git-change-fields"><label>{copy('差异块', 'Diff block')}
        <select value={block} disabled={flow.busy} onChange={event => {setBlock(Number(event.target.value)); flow.reset();}}>
          {Array.from({length: hunks}, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
        </select></label></div> : <p>{copy('将以暂存区版本恢复工作区文件。确认后会丢弃下面的改动。',
        'Restore the worktree file from the index. Confirm to discard the changes below.')}</p>}
      {flow.review && <ReviewContent preview={flow.review.preview} action={flow.review.command.action}/>}
      <Problem error={flow.error}/>
      <div className="git-change-actions git-change-footer">
        {mode === 'block' && flow.review && <button type="button" disabled={flow.busy} onClick={() => void add(block)}>
          {controls.addToChat ? copy('添加差异块引用', 'Add block reference to chat') : copy('复制差异块引用', 'Copy block reference')}
        </button>}
        {flow.review ? <button type="button" className={mode === 'restore' ? 'danger' : 'primary'} disabled={!canWrite}
          onClick={() => void flow.perform(close)}>{mode === 'restore' ? restoreLabel : blockLabel}</button>
          : mode === 'block' && <button type="button" className="primary" disabled={!canWrite || !canHunk}
            onClick={() => void flow.inspect({action: staged ? 'unstageHunk' : 'stageHunk', paths: [path], hunk: block})}>
            {copy('预览差异块', 'Review block')}
          </button>}
      </div>
    </ChangeDialog> : <Problem error={flow.error}/>}
  </>;
}
