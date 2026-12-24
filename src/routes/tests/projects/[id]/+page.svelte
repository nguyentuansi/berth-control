<script lang="ts">
  import { invalidateAll, goto } from '$app/navigation';
  import { Button } from '@berth/ui/button';
  import { Textarea } from '@berth/ui/textarea';
  import { Switch } from '@berth/ui/switch';
  import * as Alert from '@berth/ui/alert';
  import RunStatus from '$lib/components/tests/RunStatus.svelte';
  import { act, fmtAgo, fmtBytes, fmtDur } from '$lib/tests-format';
  import { toast } from '$lib/toast';
  import type { PageData } from './$types.js';

  let { data }: { data: PageData } = $props();
  const p = $derived(data.project);
  const eff = $derived(data.effective);
  const cfg = $derived(eff.config);

  let busy = $state('');
  let editing = $state(false);
  let draft = $state('');

  const SOURCE_TEXT: Record<string, string> = {
    override: "berth-control's copy. It wins over a .claude/tests.json in the project.",
    project: 'The project\'s own .claude/tests.json, versioned with its code.',
    proposal: 'Proposed by the detector from what the project already has. Nothing runs until you confirm it.'
  };

  async function run(label: string, fn: () => Promise<unknown>, done?: string) {
    busy = label;
    try {
      const r = await fn();
      if (done) toast.success(done);
      await invalidateAll();
      return r;
    } catch (e) {
      toast.error(`${label} failed`, (e as Error).message);
    } finally {
      busy = '';
    }
  }
  const confirm = () => run('Confirm', () => act('POST', `/api/tests/projects/${p.id}/confirm`), `${p.name} enabled: agents can run its tests through bct`);
  const setState = (state: string) => run(state === 'paused' ? 'Pause' : 'Resume', () => act('PATCH', `/api/tests/projects/${p.id}`, { state }), state === 'paused' ? 'Paused' : 'Resumed');
  const repropose = () => run('Propose again', () => act('PATCH', `/api/tests/projects/${p.id}`, { repropose: true }), 'Proposal updated');
  const clearOverride = () => run('Use the project file', () => act('PATCH', `/api/tests/projects/${p.id}`, { override: null }), "berth-control's copy removed");
  async function startRun(mode: 'changed' | 'all') {
    const r = (await run(mode === 'all' ? 'Run all' : 'Run changed', () => act('POST', '/api/tests/runs', { project: p.id, mode, reason: 'ui' }))) as any;
    if (!r) return;
    if (r.nothing) toast.info('Nothing to run', r.text);
    else goto(`/tests/runs/${r.id}`);
  }
  const setTrigger = (on: boolean) => run(on ? 'Turn on' : 'Turn off', () => act('PATCH', `/api/tests/projects/${p.id}`, { trigger_git: on }), on ? 'Runs on new commits: on' : 'Runs on new commits: off');
  async function buildImpact() {
    const r = (await run('Build impact map', () => act('POST', `/api/tests/projects/${p.id}/impact`))) as any;
    if (r && !r.nothing && r.id) goto(`/tests/runs/${r.id}`);
  }
  const ciLine = $derived(`bct run --range "$BEFORE..$GITHUB_SHA" --reason ci --max-wait 3300${cfg?.delegate?.ciArgs ? ' --var ' + [...cfg.delegate.ciArgs.matchAll(/\{([a-z][a-z0-9_]*)\}/g)].map((m) => m[1] + '=…').join(' --var ') : ''}`);
  let showUntested = $state(false);

  function startEdit() {
    draft = data.current ?? JSON.stringify({ version: 1, suites: [{ id: 'unit', cmd: 'npm test', globs: ['src/**'] }] }, null, 2);
    editing = true;
  }
  async function saveOverride() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft);
    } catch (e) {
      toast.error('Not valid JSON', (e as Error).message);
      return;
    }
    const ok = await run('Save', () => act('PATCH', `/api/tests/projects/${p.id}`, { override: parsed }), "berth-control's copy saved. Confirm it to run it.");
    if (ok) editing = false;
  }
</script>

<svelte:head><title>{p.name} · Tests · Berth</title></svelte:head>

<!-- A unified diff, drawn here: the @berth/ui copy this app installs predates DiffView. -->
{#snippet diffBlock(diff: string)}
  <pre class="diff b-mono">{#each diff.split('\n').filter((l) => l && !l.startsWith('---') && !l.startsWith('+++') && !l.startsWith('@@')) as l, i (i)}<span class="dl" class:add={l[0] === '+'} class:del={l[0] === '-'}>{l}</span>{/each}</pre>
{/snippet}

<a class="back" href="/tests">Tests</a>
<div class="ph">
  <div class="ph-main">
    <h1>{p.name}</h1>
    <div class="path b-mono">{p.realpath}</div>
    <div class="facts">
      <span class="state s-{p.state}">{p.state === 'enabled' ? 'Enabled' : p.state === 'discovered' ? 'Not enabled' : p.state === 'paused' ? 'Paused' : 'Archived'}</span>
      {#if p.confirmed_at && eff.confirmed}<span>Confirmed by {p.confirmed_by?.split('@')[0]} {fmtAgo(p.confirmed_at)}</span>{/if}
      <span>Last activity {fmtAgo(p.last_activity_at)}</span>
      {#if !p.is_git}<span>Not a git repository</span>{/if}
    </div>
  </div>
  <div class="ph-actions">
    {#if cfg && !eff.confirmed}
      <Button onclick={confirm} disabled={!!busy}>{p.confirmed_hash ? 'Confirm the new commands' : 'Confirm and enable'}</Button>
    {/if}
    {#if p.state === 'enabled'}
      <Button variant="outline" onclick={() => startRun('changed')} disabled={!!busy}>Run what changed</Button>
      <Button variant="outline" onclick={() => startRun('all')} disabled={!!busy}>Run all</Button>
      <Button variant="ghost" onclick={() => setState('paused')} disabled={!!busy}>Pause</Button>
    {:else if p.state === 'paused' && eff.confirmed}
      <Button variant="outline" onclick={() => setState('enabled')} disabled={!!busy}>Resume</Button>
    {/if}
  </div>
</div>

{#if eff.error}
  <Alert.Root variant="destructive" class="gap"><Alert.Title>This project has no usable config</Alert.Title><Alert.Description>{eff.error}</Alert.Description></Alert.Root>
{/if}

{#if data.confirmedDiff}
  <section>
    <h2>The commands changed since you confirmed them</h2>
    <p class="lede">Runs are refused until you confirm the commands as they are now. Suite commands are code: read what changed.</p>
    {@render diffBlock(data.confirmedDiff)}
  </section>
{/if}

<section>
  <h2>Suites</h2>
  {#if cfg?.delegate}
    <p class="lede">This project's own runner picks which suites a change needs. berth-control hands it the range and reads its one line per suite.</p>
    <pre class="cmd b-mono">{cfg.delegate.cmd} {cfg.delegate.args}</pre>
  {:else if cfg?.suites.length}
    <div class="tablewrap b-surface">
      <table>
        <thead><tr><th>Suite</th><th>Command</th><th>Runs when these change</th><th>Cost</th><th class="r">Typical</th><th>Last</th></tr></thead>
        <tbody>
          {#each cfg.suites as s (s.id)}
            {@const st = data.stats[s.id]}
            <tr>
              <td class="sid">{s.id}{#if s.exclusive}<div class="sub">runs alone</div>{:else if s.parallelSafe}<div class="sub">side by side</div>{/if}</td>
              <td><code class="b-mono">{s.cmd}</code><div class="sub">stopped after {s.timeoutMin} min{s.retry ? ', retried once on red' : ''}</div></td>
              <td class="globs b-mono">{s.globs.length ? s.globs.join('  ') : 'any change'}</td>
              <td>{#if s.cost === 'spends'}<span class="spends">Spends, needs your approval</span>{:else}Free{/if}</td>
              <td class="r">{fmtDur(st?.median_ms)}</td>
              <td>{#if st?.last_status}<RunStatus status={st.last_status} />{:else}<span class="b-mute2">Never</span>{/if}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="lede">No suites yet.</p>
  {/if}
</section>

<section>
  <h2>When it runs</h2>
  <div class="trig b-surface">
    <div class="trow">
      <div class="tlab">
        Run what new commits change
        <span class="help">When commits land on this checkout, berth-control runs the suites they touch. A branch switch, a reset or a rebase starts over without a run. Nothing is installed in the repository.</span>
      </div>
      <Switch checked={p.trigger_git} disabled={!!busy || !p.is_git || p.state !== 'enabled'} onCheckedChange={(v) => setTrigger(v)} aria-label="Run what new commits change" />
    </div>
    <div class="trow">
      <div class="tlab">
        Nightly
        <span class="help">{data.nightly.on ? `On for every enabled project with activity in the last 7 days, at ${String(data.nightly.hour).padStart(2, '0')}:00${data.nightly.impact ? ', rebuilding impact maps' : ''}.` : 'Off for every project.'} {data.nightly.last ? `Last started ${data.nightly.last}.` : ''} Change it in <a href="/tests/settings">Test settings</a>.</span>
      </div>
    </div>
    <div class="trow col">
      <div class="tlab">
        From a CI job on this machine
        <span class="help">A self-hosted runner's job asks berth-control and waits; the run happens in the job's own checkout, matched to this project by its git remote, and the summary goes to the job's page.</span>
      </div>
      <pre class="cmd b-mono">{ciLine}</pre>
    </div>
  </div>
</section>

{#if data.impact.applies}
  <section>
    <div class="sec-head">
      <h2>Impact map</h2>
      <div class="sec-actions"><Button variant="outline" size="sm" onclick={buildImpact} disabled={!!busy || p.state !== 'enabled'}>{data.impact.mapped ? 'Rebuild impact map' : 'Build impact map'}</Button></div>
    </div>
    <p class="lede">Each suite runs once with coverage on; berth-control records the files it executed. A change then runs only the suites that executed the changed files. A file no map knows (new, or never executed) falls back to the suites' globs.</p>
    <div class="tablewrap b-surface">
      <table>
        <thead><tr><th>Suite</th><th class="r">Files it executes</th><th>Built</th><th>State</th></tr></thead>
        <tbody>
          {#each data.impact.suites as s (s.id)}
            <tr>
              <td class="sid">{s.id}</td>
              <td class="r">{s.files ?? '—'}</td>
              <td>{s.built_at ? fmtAgo(s.built_at) : 'never'}{#if s.sha}{' '}<span class="b-mute2 b-mono">at {s.sha.slice(0, 7)}</span>{/if}</td>
              <td>{#if s.stale}<span class="spends">Its command changed: picked by globs until rebuilt</span>{:else if s.files}In use{:else if s.note}<span class="b-mute2">{s.note}</span>{:else}<span class="b-mute2">Picked by globs</span>{/if}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    {#if data.impact.mapped}
      <p class="lede untested">
        {#if data.impact.untestedCount}
          <strong>{data.impact.untestedCount}</strong> of {data.impact.codeFiles} code files run in no suite.
          <button type="button" class="linkish" onclick={() => (showUntested = !showUntested)} aria-expanded={showUntested}>{showUntested ? 'Hide them' : 'Show them'}</button>
        {:else}Every one of the {data.impact.codeFiles} code files runs in at least one suite.{/if}
      </p>
      {#if showUntested}
        <pre class="json b-mono">{data.impact.untested.join('\n')}{data.impact.untestedCount > data.impact.untested.length ? `\n… and ${data.impact.untestedCount - data.impact.untested.length} more` : ''}</pre>
      {/if}
    {/if}
  </section>
{/if}

<section>
  <div class="sec-head">
    <h2>Config</h2>
    <div class="sec-actions">
      {#if eff.source === 'override'}<Button variant="ghost" size="sm" onclick={clearOverride} disabled={!!busy}>Use the project file instead</Button>{/if}
      <Button variant="ghost" size="sm" onclick={repropose} disabled={!!busy}>Propose again</Button>
      {#if !editing}<Button variant="outline" size="sm" onclick={startEdit}>Edit berth-control's copy</Button>{/if}
    </div>
  </div>
  {#if eff.source}<p class="lede">{SOURCE_TEXT[eff.source]}</p>{/if}
  {#if data.projectFile.exists && eff.source === 'override'}<p class="lede">The project also has {data.projectFile.path.replace(p.realpath + '/', '')}; berth-control's copy is the one in use.</p>{/if}
  {#if data.proposalNotes.length && eff.source === 'proposal'}
    <ul class="notes">{#each data.proposalNotes as n}<li>{n}</li>{/each}</ul>
  {/if}
  {#if editing}
    <Textarea class="editor b-mono" rows={18} bind:value={draft} spellcheck={false} aria-label="berth-control's copy of the config" />
    <div class="edit-actions">
      <Button onclick={saveOverride} disabled={!!busy}>Save berth-control's copy</Button>
      <Button variant="ghost" onclick={() => (editing = false)}>Cancel</Button>
      <span class="b-mute2 hint">Saved commands still need your confirmation before they run. Nothing is written into the project.</span>
    </div>
  {:else if data.current}
    <pre class="json b-mono">{data.current}</pre>
  {/if}
  {#if data.proposalDiff}
    <details class="later">
      <summary>The detector would now propose something different</summary>
      {@render diffBlock(data.proposalDiff)}
    </details>
  {/if}
</section>

<section>
  <h2>Recent runs</h2>
  {#if data.runs.length}
    <div class="tablewrap b-surface">
      <table>
        <thead><tr><th>Run</th><th>Result</th><th>What</th><th>Asked by</th><th class="r">Took</th><th class="r">Agent read</th><th class="r">When</th></tr></thead>
        <tbody>
          {#each data.runs as r (r.id)}
            <tr>
              <td><a class="rid" href="/tests/runs/{r.id}">{r.exec_id ?? '#' + r.id}</a></td>
              <td><RunStatus status={r.status} /></td>
              <td class="what">{r.ref_label}</td>
              <td>{r.reason === 'agent' ? 'an agent' : r.reason === 'ui' ? 'you' : r.reason}</td>
              <td class="r">{r.finished_at && r.started_at ? fmtDur(new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) : '—'}</td>
              <td class="r">{fmtBytes(r.bytes)} <span class="b-mute2">of {fmtBytes(r.log_bytes)}</span></td>
              <td class="r b-mute2">{fmtAgo(r.created_at)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="lede">No runs yet.{#if p.state === 'enabled'} Agents start them with bct run, or use Run what changed above.{/if}</p>
  {/if}
</section>

<style>
  .back { display: inline-block; color: var(--b-text-3); text-decoration: none; font-size: 13px; margin: 4px 0 6px; }
  .back::before { content: '‹ '; }
  .back:hover { color: var(--b-text); }
  .ph { display: flex; gap: 18px; align-items: flex-start; flex-wrap: wrap; padding-bottom: 6px; }
  .ph-main { flex: 1; min-width: 260px; }
  h1 { font-size: 22px; font-weight: 600; margin: 0; letter-spacing: -0.01em; }
  .path { color: var(--b-text-3); font-size: 12px; margin-top: 3px; word-break: break-all; }
  .facts { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 10px; font-size: 13px; color: var(--b-text-2); }
  .state { font-weight: 500; }
  .s-enabled { color: var(--b-ok); }
  .s-paused { color: var(--b-warn); }
  .s-archived { color: var(--b-text-3); }
  .ph-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  :global(.gap) { margin-top: 14px; }
  section { margin-top: 26px; }
  h2 { font-size: 15px; font-weight: 600; margin: 0 0 6px; }
  .sec-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .sec-actions { margin-left: auto; display: flex; gap: 6px; }
  .lede { color: var(--b-text-2); font-size: 13.5px; margin: 0 0 10px; max-width: 72ch; line-height: 1.5; }
  .cmd, .json { background: var(--b-surface); border: 1px solid var(--b-border); border-radius: 10px; padding: 12px 14px; font-size: 12.5px; overflow-x: auto; margin: 0; }
  .json { max-height: 420px; }
  .tablewrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; font-weight: 500; color: var(--b-text-3); font-size: 12px; padding: 9px 12px; border-bottom: 1px solid var(--b-border); white-space: nowrap; }
  td { padding: 9px 12px; border-bottom: 1px solid var(--b-border); vertical-align: top; }
  tr:last-child td { border-bottom: 0; }
  .r { text-align: right; white-space: nowrap; }
  .sid { font-weight: 600; white-space: nowrap; }
  code { font-size: 12.5px; }
  .globs { font-size: 12px; color: var(--b-text-2); }
  .sub { font-size: 12px; color: var(--b-text-3); margin-top: 2px; font-weight: 400; }
  .spends { color: var(--b-warn); }
  .rid { color: var(--b-text); font-weight: 500; text-decoration: none; font-family: var(--b-mono); font-size: 12.5px; }
  .rid:hover { color: var(--b-accent); }
  .rid:focus-visible, .back:focus-visible { outline: 2px solid var(--b-accent); outline-offset: 2px; border-radius: 4px; }
  .what { color: var(--b-text-2); max-width: 340px; word-break: break-word; }
  .notes { margin: 0 0 10px; padding-left: 18px; color: var(--b-text-2); font-size: 13px; }
  :global(.editor) { font-size: 12.5px !important; }
  .edit-actions { display: flex; gap: 8px; align-items: center; margin-top: 8px; flex-wrap: wrap; }
  .hint { font-size: 12.5px; }
  .later { margin-top: 12px; }
  .trig { padding: 2px 16px; }
  .trow { display: flex; align-items: center; gap: 18px; padding: 12px 0; }
  .trow + .trow { border-top: 1px solid var(--b-border); }
  .trow.col { flex-direction: column; align-items: stretch; gap: 8px; }
  .tlab { flex: 1; font-size: 13.5px; font-weight: 500; display: flex; flex-direction: column; gap: 2px; }
  .help { font-weight: 400; color: var(--b-text-3); font-size: 12.5px; line-height: 1.45; max-width: 80ch; }
  .help a { color: var(--b-accent); }
  .untested { margin-top: 10px; }
  .linkish { background: none; border: 0; padding: 0; color: var(--b-accent); font: inherit; cursor: pointer; margin-left: 6px; }
  .linkish:hover { text-decoration: underline; }
  .linkish:focus-visible { outline: 2px solid var(--b-accent); outline-offset: 2px; border-radius: 3px; }
  .diff { background: var(--b-surface); border: 1px solid var(--b-border); border-radius: 10px; padding: 8px 0; font-size: 12.5px; overflow-x: auto; margin: 0; max-height: 480px; }
  .dl { display: block; padding: 0 14px; white-space: pre; }
  .dl.add { background: color-mix(in oklab, var(--b-ok) 14%, transparent); color: var(--b-text); }
  .dl.del { background: color-mix(in oklab, var(--b-bad) 12%, transparent); color: var(--b-text-2); }
  .later summary { cursor: pointer; color: var(--b-text-2); font-size: 13px; margin-bottom: 8px; }
</style>
