import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

// Allow Berth to be reached from custom hostnames (LAN, reverse proxies, etc).
// `.ts.net` is always permitted because that's Tailscale's universal TLD —
// every tailnet lives under it (e.g. `your-machine.tailXXXXX.ts.net`), so
// allowing the suffix covers Tailscale users out of the box without leaking
// any particular user's tailnet name into the source.
// Add more via BERTH_CONTROL_ALLOWED_HOSTS="foo.local,.example.com" (comma-separated;
// leading dot matches any subdomain).
const extraHosts = (process.env.BERTH_CONTROL_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

export default defineConfig({
  // Tailwind 4 generates the utilities @berth/ui's components are written in
  // (app.css imports @berth/ui/styles.css). Without this plugin that import
  // only inlines Tailwind's preflight and theme: no utility is generated, and
  // every @berth/ui component renders unstyled (measured: no `.h-8{` rule in
  // the built CSS, Buttons drawn as plain text, Switch invisible).
  plugins: [tailwindcss(), sveltekit()],
  server: {
    port: Number(process.env.BERTH_CONTROL_PORT ?? 5202),
    strictPort: true,
    host: process.env.BERTH_CONTROL_HOST ?? '127.0.0.1',
    allowedHosts: ['localhost', '127.0.0.1', '.ts.net', ...extraHosts]
  },
  // better-sqlite3 is a native module — keep Vite from bundling it.
  optimizeDeps: { exclude: ['better-sqlite3'] },
  ssr: { external: ['better-sqlite3'] }
});
