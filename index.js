/**
 * dsh-auto-expand-sessions · 宿主半部（极简）
 *
 * 本插件的功能全部在浏览器侧（client.js）。宿主侧这一条 entry 的作用，
 * 是让 dsh-client-modules 在扫描活跃 Loader entry 时发现本包声明了
 * `dsh.client`，从而把 client.js 发布进页面启动图。
 *
 * 没有 inject、没有路由、不读写任何文件，启动后立即 active。
 */
export const name = 'dsh-auto-expand-sessions'

export function apply() {
  // 无需宿主逻辑。
}
