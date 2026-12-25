// Builds public/index.html from src/. Run `node tools/build.mjs` after editing anything in src/.
// Run `python3 tools/pack.py` first when assets/game-data.json changed.
import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';import {execFileSync} from 'node:child_process';import {fileURLToPath} from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), src = f => fs.readFileSync(path.join(root, 'src', f), 'utf8'), pub = path.join(root, 'public');
const min = (code, loader) => execFileSync('npx', ['--yes', 'esbuild@0.25.12', '--minify', '--charset=utf8', '--loader=' + loader, '--log-level=error'], { input: code, maxBuffer: 1 << 28 }).toString().trim();
const data = fs.readdirSync(pub).find(f => /^game\.\w+\.bin$/.test(f));
// the 3D library almost never changes, so it is its own file that browsers keep
const three = src('three.js'), lib = 'three.' + crypto.createHash('sha1').update(three).digest('hex').slice(0, 10) + '.js';
fs.mkdirSync(path.join(pub, 'lib'), { recursive: true });
for (const f of fs.readdirSync(path.join(pub, 'lib'))) if (f !== lib) fs.unlinkSync(path.join(pub, 'lib', f));
fs.writeFileSync(path.join(pub, 'lib', lib), three);
// the account code is shared with the worker: without its module parts it can go inside a page
const profile = () => src('profile.js').replace(/^export /gm, '');
let html = src('game.html').replace('{{PROFILE}}', profile);
const whole = html;
html = html.replace(/<style([^>]*)>([\s\S]*?)<\/style>/g, (_, a, c) => `<style${a}>${min(c, 'css')}</style>`);
html = html.replace(/<script>([\s\S]*?)<\/script>/g, (_, c) => `<script>${min(c, 'js').replace(/<\/script/g, '<\\/script')}</script>`);
let hud = src('hud.html');
hud = hud.replace(/<style([^>]*)>([\s\S]*?)<\/style>/g, (_, a, c) => `<style${a}>${min(c, 'css')}</style>`).replace(/<script>([\s\S]*?)<\/script>/g, (_, c) => `<script>${min(c, 'js')}</script>`).replace(/<!--[\s\S]*?-->/g, '');
const put = { DATA: data, DATASIZE: String(fs.statSync(path.join(pub, data)).size), THREE: 'lib/' + lib, HUD: hud.replaceAll('</', '<\\/') };
const fill = s => s.replace(/\{\{(\w+)\}\}/g, (m, k) => put[k] ?? m);
html = fill(html);
fs.writeFileSync(path.join(pub, 'index.html'), html);
// the same page with its names intact: LimeLite Royale (the battle royale site) puts its own part on top of this
fs.writeFileSync(path.join(pub, 'engine.txt'), fill(whole));
fs.writeFileSync(path.join(pub, 'link.html'), src('link.html').replace('{{PROFILE}}', profile));
console.log('index.html', html.length, 'data', data, 'lib', lib);
