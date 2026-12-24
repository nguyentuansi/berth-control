<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { Button } from '@berth/ui/button';
  import RunStatus from '$lib/components/tests/RunStatus.svelte';
  import { act, fmtAgo, fmtDur } from '$lib/tests-format';
  import { toast } from '$lib/toast';
  import type { PageData } from './$types.js';

  let { data }: { data: PageData } = $props();
  $effect(() => {
    const t = setInterval(() => invalidateAll(), 2000);
    return () => clearInterval(t);
  });
  async function post(label: string, url: string) {
    try {
      await act('POST', url, {});
      toast.success(label);
      await invalidateAll();
    } catch (e) {
      toast.error(`${label} failed`, (e as Error).message);
    }
  }
  const who = (reason: string) => (reason === 'agent' ? 'an agent' : reason === 'ui' ? 'you' : reason);
</script>

<svelte:head><title>Queue · Tests · Berth</title></svelte:head>

<a class="back" href="/tests">Tests</a>
<h1>Queue</h1>
<p class="lede">
  {data.concurrency} {data.concurrency === 1 ? 'run' : 'runs'} at a time; agents go first, then runs you start, then git, CI and nightly ones.
  {#if data.worker.running}The worker is running (pid {data.worker.pid}).{:else}<span class="bad">The worker is not running: nothing leaves the queue until it is.</span>{/if}
</p>

<section>
  <h2>Running <span class="cnt">{data.running.length}</span></h2>
  {#if data.running.length}
    <ul class="list">
      {#each data.running as r (r.id)}
        <li>
          <RunStatus status="running" />
          <a href="/tests/runs/{r.id}" class="rid">#{r.id}</a>
          <strong>{r.name}</strong>
          <span class="m">{r.ref_label}, asked by {who(r.reason)}, for {fmtDur(Date.now() - new Date(r.started_at ?? r.created_at).getTime())}</span>
          <Button class="push" variant="outline" size="sm" disabled={r.cancel_requested} onclick={() => post('Cancel asked', `/api/tests/runs/${r.id}/cancel`)}>{r.cancel_requested ? 'Cancelling…' : 'Cancel'}</Button>
        </li>
      {/each}
    </ul>
  {:else}<p class="lede">Nothing is running.</p>{/if}
</section>

<section>
  <h2>Queued <span class="cnt">{data.queued.length}</span></h2>
  {#if data.queued.length}
    <ul class="list">
      {#each data.queued as r (r.id)}
        <li>
          <RunStatus status="queued" />
          <a href="/tests/runs/{r.id}" class="rid">#{r.id}</a>
          <strong>{r.name}</strong>
          <span class="m">{r.ref_label}, asked by {who(r.reason)} {fmtAgo(r.created_at)}{r.needs_approval && !r.approved_at ? '; spends, waits for your approval' : ''}</span>
          <span class="push">
            {#if r.needs_approval && !r.approved_at}<Button size="sm" onclick={() => post('Approved', `/api/tests/runs/${r.id}/approve`)}>Approve</Button>{/if}
            <Button variant="outline" size="sm" onclick={() => post('Cancelled', `/api/tests/runs/${r.id}/cancel`)}>Cancel</Button>
          </span>
        </li>
      {/each}
    </ul>
  {:else}<p class="lede">The queue is empty.</p>{/if}
</section>

<style>
  .back { display: inline-block; color: var(--b-text-3); text-decoration: none; font-size: 13px; margin: 4px 0 6px; }
  .back::before { content: '‹ '; }
  h1 { font-size: 22px; font-weight: 600; margin: 0; }
  .lede { color: var(--b-text-2); font-size: 13.5px; margin: 6px 0 0; max-width: 72ch; line-height: 1.5; }
  .bad { color: var(--b-bad); }
  section { margin-top: 22px; }
  h2 { font-size: 15px; font-weight: 600; margin: 0 0 8px; }
  .cnt { color: var(--b-text-3); font-weight: 400; }
  .list { list-style: none; margin: 0; padding: 0; border: 1px solid var(--b-border); border-radius: 10px; background: var(--b-surface); }
  .list li { display: flex; align-items: center; gap: 12px; padding: 10px 14px; font-size: 13.5px; flex-wrap: wrap; }
  .list li + li { border-top: 1px solid var(--b-border); }
  .rid { font-family: var(--b-mono); font-size: 12.5px; color: var(--b-text); text-decoration: none; }
  .rid:hover { color: var(--b-accent); }
  .m { color: var(--b-text-2); }
  .push, .list :global(.push) { margin-left: auto; display: inline-flex; gap: 6px; }
</style>
