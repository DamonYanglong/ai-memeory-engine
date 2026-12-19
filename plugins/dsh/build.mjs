import { build } from 'esbuild'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const { name } = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'))
const out = join(root, 'dist', name)
await mkdir(out, { recursive: true })
const host = await build({
  absWorkingDir: root, entryPoints: ['plugins/dsh/index.js'], outfile: join(out, 'index.js'),
  bundle: true, format: 'esm', platform: 'node', target: 'node22', metafile: true,
  external: ['@deepseek-ai/dsh-llm'],
  banner: { js: 'import {createRequire} from "node:module"; const require = createRequire(import.meta.url);' }
})
// Use DSH's React instance and its lazy client factory, not a second renderer.
await build({
  absWorkingDir: root, entryPoints: ['plugins/dsh/client.jsx'], outfile: join(out, 'client.js'),
  bundle: true, platform: 'browser', format: 'cjs', target: 'es2022', external: ['react'],
  loader: { '.css': 'text' },
  banner: { js: 'window.__ModuleLoader__.load({ id: ' + JSON.stringify(name) + ', factory(require) { const module = {exports:{}};' },
  footer: { js: 'return module.exports; } });' }
})

await mkdir(join(out, 'locale'), { recursive: true })
await copyFile(join(root, 'LICENSE'), join(out, 'LICENSE'))
for (const name of ['package.json', 'cordis.patch.yml', 'README.md', 'icon.svg', 'locale/en.json', 'locale/zh.json']) {
  await copyFile(join(here, name), join(out, name))
}
const packages = new Set()
for (const input of Object.keys(host.metafile.inputs)) {
  const match = input.replaceAll('\\', '/').match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)
  if (match) packages.add(match[1])
}
let notice = 'MistCedar (AI Memory Engine) · MIT\n'
for (const path of [...packages].sort()) {
  const dir = join(root, path)
  const { name, version } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  const file = (await readdir(dir)).find(f => /^license(\.md|\.txt)?$/i.test(f))
  if (!file) throw new Error('Missing license for ' + name)
  notice += '\n' + name + ' ' + version + '\n' + await readFile(join(dir, file), 'utf8') + '\n'
}
await writeFile(join(out, 'NOTICE.txt'), notice)
console.log(out)
