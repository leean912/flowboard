import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // Read FLOWBOARD_PORT from the shell or .env, like the server does.
  const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env };
  const serverPort = Number(env.FLOWBOARD_PORT ?? 4317);
  return {
    root: 'web',
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      proxy: {
        '/api': {
          target: `http://127.0.0.1:${serverPort}`,
          // If the server stops mid-response (`npm run dev` restarts it on every change), the proxy keeps
          // the browser's side open with nothing coming through: the live updates go quiet and the board
          // never shows it's offline. Close the browser's side too, so it reconnects and catches up.
          configure: (proxy) => {
            proxy.on('proxyRes', (proxyRes, _req, res) => {
              proxyRes.on('close', () => {
                if (!res.writableEnded) res.destroy();
              });
            });
          },
        },
      },
    },
    build: { outDir: 'dist', emptyOutDir: true },
  };
});
