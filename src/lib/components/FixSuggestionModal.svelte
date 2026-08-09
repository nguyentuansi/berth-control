<script lang="ts">
  import { X, Sparkles, Copy, Check } from 'lucide-svelte';
  import { toast } from '$lib/toast.js';

  // Shows the text suggestion returned by Claude Code for a failed git
  // operation. Read-only — the suggestion is a human recommendation, not
  // an executable script. berth-control never auto-runs what appears here.

  let {
    appName,
    kind,
    loading,
    suggestion,
    errorMessage,
    elapsedMs,
    onClose
  }: {
    appName: string;
    kind: string;
    loading: boolean;
    suggestion: string | null;
    errorMessage: string | null;
    elapsedMs: number | null;
    onClose: () => void;
  } = $props();

  let copied = $state(false);

  async function copy() {
    if (!suggestion) return;
    try {
      await navigator.clipboard.writeText(suggestion);
      copied = true;
      setTimeout(() => (copied = false), 1_500);
    } catch {
      toast.error('Could not copy to clipboard');
    }
  }
</script>

<div
  class="scrim"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose();
  }}
>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="fx-title">
    <header>
      <h2 id="fx-title">
        <Sparkles size={16} /> Claude Code fix
        <span class="ctx">— {appName} · <code>{kind}</code></span>
      </h2>
      <button class="close" type="button" onclick={onClose} title="Close">
        <X size={12} />
      </button>
    </header>

    <div class="body">
      {#if loading}
        <div class="pending">
          <div class="spinner" aria-hidden="true"></div>
          <p>Claude is fixing this…</p>
          <p class="muted">
            Running <code>claude -p</code> inside the repo with git write
            access. Prompt forbids destructive ops (no push, no hard-reset,
            no branch delete) and prefers stash → pull → pop.
          </p>
        </div>
      {:else if errorMessage}
        <div class="err">
          <p><strong>Couldn't get a suggestion.</strong></p>
          <pre>{errorMessage}</pre>
        </div>
      {:else if suggestion}
        <pre class="answer">{suggestion}</pre>
        {#if elapsedMs != null}
          <p class="muted">
            done in {(elapsedMs / 1000).toFixed(1)}s · re-click Pull on the
            card to confirm the working tree is clean
          </p>
        {/if}
      {/if}
    </div>

    <footer>
      {#if suggestion}
        <button class="b-btn" type="button" onclick={copy}>
          {#if copied}
            <Check size={12} /> Copied
          {:else}
            <Copy size={12} /> Copy
          {/if}
        </button>
      {/if}
      <button class="b-btn" type="button" onclick={onClose}>Close</button>
    </footer>
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.35);
    display: grid;
    place-items: center;
    z-index: 100;
  }
  .modal {
    width: 640px;
    max-width: 92vw;
    max-height: 82vh;
    background: var(--b-surface);
    border: 1px solid var(--b-border);
    border-radius: 10px;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.25);
    display: flex;
    flex-direction: column;
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 12px 14px;
    border-bottom: 1px solid var(--b-border);
    gap: 8px;
  }
  header h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--b-text);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ctx {
    color: var(--b-text-2);
    font-weight: 500;
    font-size: 12.5px;
  }
  .ctx code {
    font-family: var(--b-mono);
    font-size: 11.5px;
  }
  .close {
    background: transparent;
    border: 0;
    color: var(--b-text-3);
    cursor: pointer;
    padding: 4px;
    border-radius: 4px;
  }
  .close:hover { color: var(--b-text); background: var(--b-surface-2); }
  .body {
    padding: 14px;
    overflow: auto;
    min-height: 120px;
  }
  .pending {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    padding: 24px 0;
    text-align: center;
  }
  .pending p { margin: 0; font-size: 13px; }
  .spinner {
    width: 22px;
    height: 22px;
    border: 2px solid var(--b-border);
    border-top-color: var(--b-info);
    border-radius: 50%;
    animation: spin 800ms linear infinite;
  }
  @keyframes spin {
    to { transform: rotate(360deg); }
  }
  .muted {
    color: var(--b-text-2);
    font-size: 11.5px;
    margin: 8px 0 0;
  }
  .answer {
    margin: 0;
    font-family: var(--b-mono);
    font-size: 12.5px;
    line-height: 1.55;
    color: var(--b-text);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .err p { margin: 0 0 8px; font-size: 13px; }
  .err pre {
    margin: 0;
    font-family: var(--b-mono);
    font-size: 12px;
    color: var(--b-bad);
    white-space: pre-wrap;
    word-break: break-word;
    background: var(--b-surface-2);
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid var(--b-border);
  }
  footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 10px 14px;
    border-top: 1px solid var(--b-border);
    background: var(--b-surface-2);
  }
</style>
