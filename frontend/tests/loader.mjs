// node:test 加载器：用 esbuild 即时转译 TypeScript，并把 @/ 别名指向 src。
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve as resolvePath } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolvePath(here, '..')

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@/')) {
    return nextResolve(pathToFileURL(resolvePath(root, 'src', specifier.slice(2))).href, context)
  }
  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  if (url.endsWith('.ts')) {
    const result = await build({
      entryPoints: [fileURLToPath(url)],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      external: [],
      logLevel: 'silent',
    })
    return { format: 'module', source: result.outputFiles[0].text, shortCircuit: true }
  }
  return nextLoad(url, context)
}
