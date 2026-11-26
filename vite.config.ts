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
      proxy: { '/api': `http://127.0.0.1:${serverPort}` },
    },
    build: { outDir: 'dist', emptyOutDir: true },
  };
});
