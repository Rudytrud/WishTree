// Vercel build: the website exactly as designed (website/public), plus the launchpad bridge bundle.
import { cpSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
rmSync('dist', { recursive: true, force: true });
cpSync('website/public', 'dist', { recursive: true });
rmSync('dist/setup.html', { force: true }); // owner page of the old host; tracking now covers every WishTree coin automatically
execFileSync('npx', ['vite', 'build', '--config', 'website/vite.config.ts'], { stdio: 'inherit' });
