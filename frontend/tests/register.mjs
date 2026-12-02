// node:test 入口：注册 TS/别名加载钩子。
import { register } from 'node:module'

register(new URL('./loader.mjs', import.meta.url))
