<script lang="ts">
  import { invalidateAll, goto } from '$app/navigation';
  import { Button } from '@berth/ui/button';
  import { Input } from '@berth/ui/input';
  import * as Tabs from '@berth/ui/tabs';
  import * as Alert from '@berth/ui/alert';
  import ReadBar from '$lib/components/tests/ReadBar.svelte';
  import RunStatus from '$lib/components/tests/RunStatus.svelte';
  import { act, fmtAgo } from '$lib/tests-format';
  import { toast } from '$lib/toast';
  import type { PageData } from './$types.js';

  let { data }: { data: PageData } = $props();

  let tab = $state('enabled');
  let adding = $state(false);
  let addPath = $state('');
  let q = $state('');
  let scanning = $state(false);

  const counts = $derived({
    enabled: data.projects.filter((p) => p.state === 'enabled').length,
    discovered: data.projects.filter((p) => p.state === 'discovered').length,
    paused: data.projects.filter((p) => p.state === 'paused').length,
    archived: data.projects.filter((p) => p.state === 'archived').length
  });
  const shown = $derived(
    data.projects.filter((p) => p.state === tab && (!q || p.name.toLowerCase().includes(q.toLowerCase()) || p.realpath.toLowerCase().includes(q.toLowerCase())))
  );
  // What needs the operator: proposals to confirm, commands that changed, spends to approve.
  const toConfirm = $derived(data.projects.filter((p) => p.state === 'discovered' && p.suites.length && !p.error && p.last_activity_at));
  const changed = $derived(data.projects.filter((p) => p.state === 'enabled' && !p.confirmed));

  async function addProject(e: SubmitEvent) {
    e.preventDefault();
    try {
      const r = await act('POST', '/api/tests/projects', { path: addPath.trim() });
      toast.success('Project added', 'Check its suites and confirm them to enable it.');
      adding = false;
      addPath = '';
      await goto(`/tests/projects/${r.id}`);
    } catch (err) {
      toast.error('Not added', (err as Error).message);
    }
  }

  async function rescan() {
    scanning = true;
    try {
      const r = await act('POST', '/api/tests/discover');
      toast.success(`Scanned ${r.found} projects`, `${r.inserted} new, ${r.archived} archived`);
      await invalidateAll();
    } catch (e) {
      toast.error('Rescan failed', (e as Error).message);
    } finally {
      scanning = false;
    }
  }
</script>

<svelte:head><title>Tests · Berth</title></svelte:head>

<div class="t-head">
  <div class="t-title">
    <h1>Tests</h1>
    <p>Suites run here, outside the coding agents. An agent reads a short summary; the full output stays in logs on this machine.</p>
  </div>
  <div class="t-links">
    <a class="t-link" href="/tests/queue">Queue{#if (data.queue.running ?? 0) + (data.queue.queued ?? 0)}<span class="cnt">{(data.queue.running ?? 0) + (data.queue.queued ?? 0)}</span>{/if}</a>
    <a class="t-link" href="/tests/settings">Settings</a>
    <Button variant="ghost" size="sm" onclick={() => (adding = !adding)} aria-expanded={adding}>Add by path</Button>
    <Button variant="outline" size="sm" onclick={rescan} disabled={scanning}>{scanning ? 'Scanning…' : 'Rescan projects'}</Button>
  </div>
</div>
{#if adding}
  <form class="addform b-surface" onsubmit={addProject}>
    <Input placeholder="/absolute/path/to/a/project" bind:value={addPath} aria-label="Project folder" class="addpath b-mono" />
    <Button type="submit" size="sm" disabled={!addPath.trim().startsWith('/')}>Add project</Button>
    <span class="b-mute2 addhint">A folder inside a repo adds the repo. Nothing runs until you confirm its suites.</span>
  </form>
{/if}

<section class="today b-surface" aria-label="Today">
  <div class="fig">
    <span class="n">{data.today.runs}</span>
    <span class="l">{data.today.runs === 1 ? 'run' : 'runs'} today</span>
  </div>
  <div class="bar"><ReadBar logged={data.today.logBytes} read={data.today.sentBytes} /></div>
</section>

{#if !data.worker.running}
  <Alert.Root variant="destructive" class="mt">
    <Alert.Title>The test worker is not running</Alert.Title>
    <Alert.Description>
      Queued runs wait until it is. berth-control starts it within 15 seconds of noticing{data.worker.error ? `; the last attempt said: ${data.worker.error}` : ''}.
    </Alert.Description>
  </Alert.Root>
{/if}

{#if toConfirm.length || changed.length || data.waitingRuns.length}
  <section class="waiting">
    <h2>Waiting on you</h2>
    <ul>
      {#each data.waitingRuns as r (r.id)}
        <li><span class="what"><strong>{r.name}</strong> run #{r.id} spends money or credits and waits for your approval.</span><a class="go" href="/tests/runs/{r.id}">Review run</a></li>
      {/each}
      {#each changed as p (p.id)}
        <li><span class="what"><strong>{p.name}</strong> changed its suite commands since you confirmed them. Its runs are refused until you confirm again.</span><a class="go" href="/tests/projects/{p.id}">Review changes</a></li>
      {/each}
      {#each toConfirm.slice(0, 6) as p (p.id)}
        <li><span class="what"><strong>{p.name}</strong> has {p.suites.length === 1 && p.suites[0] === 'delegate' ? 'its own test runner' : `${p.suites.length} proposed ${p.suites.length === 1 ? 'suite' : 'suites'}`}, not run until you confirm.</span><a class="go" href="/tests/projects/{p.id}">Review suites</a></li>
      {/each}
      {#if toConfirm.length > 6}<li class="more">{toConfirm.length - 6} more in Discovered.</li>{/if}
    </ul>
  </section>
{/if}

<section class="projects">
  <div class="bar-row">
    <Tabs.Root bind:value={tab}>
      <Tabs.List>
        <Tabs.Trigger value="enabled">Enabled <span class="tc">{counts.enabled}</span></Tabs.Trigger>
        <Tabs.Trigger value="discovered">Discovered <span class="tc">{counts.discovered}</span></Tabs.Trigger>
        <Tabs.Trigger value="paused">Paused <span class="tc">{counts.paused}</span></Tabs.Trigger>
        <Tabs.Trigger value="archived">Archived <span class="tc">{counts.archived}</span></Tabs.Trigger>
      </Tabs.List>
    </Tabs.Root>
    <Input class="search" placeholder="Find a project" bind:value={q} aria-label="Find a project" />
  </div>

  {#if shown.length}
    <div class="tablewrap b-surface">
      <table>
        <thead>
          <tr><th>Project</th><th>Last run</th><th>Suites</th><th>Config</th><th class="r">Last activity</th></tr>
        </thead>
        <tbody>
          {#each shown as p (p.id)}
            <tr>
              <td>
                <a class="pname" href="/tests/projects/{p.id}">{p.name}</a>
                <div class="path b-mono">{p.realpath}</div>
              </td>
              <td>
                {#if p.last}
                  <a href="/tests/runs/{p.last.id}" class="lastrun"><RunStatus status={p.last.status} /></a>
                  <div class="sub">{p.last.exec ? 'capture' : p.last.ref_label}, {fmtAgo(p.last.created_at)}</div>
                {:else}<span class="b-mute2">Never run</span>{/if}
              </td>
              <td class="suites">{#if p.suites.length}{p.suites.join(', ')}{:else}<span class="b-mute2">None found</span>{/if}</td>
              <td>
                {#if p.error}<span class="bad">{p.error.length > 70 ? p.error.slice(0, 70) + '…' : p.error}</span>
                {:else if p.state === 'enabled' && !p.confirmed}<span class="bad">Changed, confirm again</span>
                {:else if p.confirmed}Confirmed{:else if p.source === 'proposal'}Proposed{:else if p.source}Not confirmed{:else}—{/if}
              </td>
              <td class="r b-mute2">{fmtAgo(p.last_activity_at)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <div class="empty b-surface">
      {#if q}No project matches “{q}”.
      {:else if tab === 'enabled'}No project is enabled yet. Open one under Discovered, check its suite commands, and confirm them; agents can then run its tests through bct.
      {:else if tab === 'discovered'}Nothing new. Projects appear here once Claude Code has worked in them, or once an app points at them.
      {:else if tab === 'paused'}No paused projects.
      {:else}Nothing archived. A project is archived when its folder is gone or nothing happened in it for 90 days.{/if}
    </div>
  {/if}
</section>

<style>
  .t-head { display: flex; align-items: flex-end; gap: 18px; padding: 6px 0 16px; flex-wrap: wrap; }
  .t-title { max-width: 68ch; }
  h1 { font-size: 22px; font-weight: 600; margin: 0; letter-spacing: -0.01em; }
  .t-title p { margin: 6px 0 0; color: var(--b-text-2); font-size: 13.5px; line-height: 1.5; }
  .t-links { margin-left: auto; display: flex; align-items: center; gap: 4px; }
  .t-link { color: var(--b-text-2); text-decoration: none; font-size: 13px; padding: 6px 10px; border-radius: 8px; display: inline-flex; gap: 6px; align-items: center; }
  .t-link:hover { background: var(--b-surface-2); color: var(--b-text); }
  .cnt { background: var(--b-accent-soft); color: var(--b-accent); border-radius: 9px; padding: 0 6px; font-size: 11.5px; font-variant-numeric: tabular-nums; }

  .addform { display: flex; gap: 8px; align-items: center; padding: 10px 12px; margin-bottom: 14px; flex-wrap: wrap; }
  .addform :global(.addpath) { flex: 1; min-width: 260px; }
  .addhint { font-size: 12.5px; }
  .today { display: grid; grid-template-columns: auto 1fr; gap: 28px; align-items: center; padding: 18px 20px; }
  .fig { display: flex; align-items: baseline; gap: 8px; }
  .fig .n { font-size: 34px; font-weight: 600; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; line-height: 1; }
  .fig .l { color: var(--b-text-2); font-size: 13px; }
  :global(.mt) { margin-top: 14px; }

  h2 { font-size: 15px; font-weight: 600; margin: 0 0 8px; }
  .waiting { margin-top: 22px; }
  .waiting ul { list-style: none; margin: 0; padding: 0; border: 1px solid var(--b-border); border-left: 3px solid var(--b-accent); border-radius: 10px; background: var(--b-surface); }
  .waiting li { display: flex; gap: 14px; align-items: center; padding: 10px 14px; font-size: 13.5px; }
  .waiting li + li { border-top: 1px solid var(--b-border); }
  .waiting .what { flex: 1; min-width: 0; color: var(--b-text-2); }
  .waiting .what strong { color: var(--b-text); font-weight: 600; }
  .go { color: var(--b-accent); text-decoration: none; font-size: 13px; font-weight: 500; white-space: nowrap; }
  .go:hover { text-decoration: underline; }
  .more { color: var(--b-text-3); }

  .projects { margin-top: 24px; }
  .bar-row { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; flex-wrap: wrap; }
  .bar-row :global(.search) { margin-left: auto; max-width: 260px; }
  .tc { color: var(--b-text-3); font-variant-numeric: tabular-nums; margin-left: 2px; }
  .tablewrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; font-weight: 500; color: var(--b-text-3); font-size: 12px; padding: 10px 14px; border-bottom: 1px solid var(--b-border); }
  td { padding: 10px 14px; border-bottom: 1px solid var(--b-border); vertical-align: top; }
  tr:last-child td { border-bottom: 0; }
  .r { text-align: right; white-space: nowrap; }
  .pname { color: var(--b-text); font-weight: 600; text-decoration: none; }
  .pname:hover { color: var(--b-accent); }
  .pname:focus-visible, .lastrun:focus-visible, .go:focus-visible, .t-link:focus-visible { outline: 2px solid var(--b-accent); outline-offset: 2px; border-radius: 4px; }
  .path { font-size: 11.5px; color: var(--b-text-3); margin-top: 2px; word-break: break-all; }
  .lastrun { color: var(--b-text); text-decoration: none; }
  .sub { font-size: 12px; color: var(--b-text-3); margin-top: 2px; }
  .suites { color: var(--b-text-2); max-width: 260px; }
  .bad { color: var(--b-bad); }
  .empty { padding: 28px 20px; color: var(--b-text-2); font-size: 13.5px; max-width: none; line-height: 1.5; }
  @media (max-width: 720px) {
    .today { grid-template-columns: 1fr; gap: 14px; }
    .bar-row :global(.search) { margin-left: 0; max-width: none; width: 100%; }
    th:nth-child(3), td:nth-child(3), th:nth-child(4), td:nth-child(4) { display: none; }
    .path { display: none; }
    .bar-row :global([data-slot='tabs-list']) { max-width: 100%; overflow-x: auto; }
  }
</style>
