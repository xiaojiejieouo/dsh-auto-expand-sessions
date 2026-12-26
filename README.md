# dsh-auto-expand-sessions · 历史会话自动全部展开

DeepSeek Harness（DSH）小插件。解决一个很具体的麻烦：

> 左侧「工作区」下每个工作区默认只显示前 **5** 条历史会话，剩下的收在「展开其余 N 个会话」里；点一次只多显示 5 条，要连点十几次才能看到全部，而且刷新或重开后又会缩回去。

装上这个插件后：**会话列表出现折叠就自动全部点开，展开后也不会再被折叠收起**。

## 功能

- **自动全部展开**：只要侧边栏出现「展开其余 N 个会话」按钮，插件就按官方自己的点击逻辑逐个点开，直到该工作区全部会话都显示出来（多个工作区各自独立处理）。
- **不再折叠收起**：全部展开后官方会留一个「收起」按钮，插件开启时把它隐藏，手滑也点不到；列表保持全展开。
- **一直保持**：新建会话、切换工作区、折叠后重新打开、刷新页面或重启应用，只要按钮再次出现就继续自动展开。
- **可随时关掉**：设置 → 通用设置 → 常规（General）里有一行「历史会话自动全部展开」开关。关闭后立即恢复官方默认行为（每区先显示 5 条、「收起」按钮重新出现），并且记住选择。
- **不碰官方文件**：纯客户端插件，不改 `app.asar`、不改官方源码、不删节点、不改 React props；卸载后界面回到原样。

## 安装

把这个文件夹放到任意位置，用 DSH 自带的插件管理装进 `desktop` profile：

```bash
dsh plugin --profile desktop add "link:<dsh-auto-expand-sessions 文件夹的绝对路径>"
```

装完无需重启：DSH 的插件热加载会把新 bundle 下发给当前页面，侧边栏立刻自动展开。

也可以用随附的打包安装包 `dsh-auto-expand-sessions-1.0.0.tgz`（解压后 `package/` 目录即插件目录），按同样方式安装。

## 卸载

```bash
dsh plugin --profile desktop remove dsh-auto-expand-sessions
```

卸载后刷新页面（或重启应用）即恢复官方原样；插件没有在 profile 的 `cordis.patch.yml` 里写任何东西。

## 开关

- 位置：**设置 → 通用设置 → 常规**，标题「历史会话自动全部展开」。
- 默认开启。关闭状态存在浏览器 `localStorage` 的 `dsh-auto-expand-sessions:v1` 键里（`{"enabled":false}`），刷新后仍保持关闭。
- 想临时恢复官方折叠（比如想手动收起）时关掉即可，重新打开后立即把当前所有折叠会话全部展开。

## 工作原理

DSH 官方 `@deepseek-ai/dsh-client-ui-workspace` 的工作区浏览器里：

- 每个分组（工作区）的非空会话默认只渲染前 `SESSION_WATERMARK_BASE = 5` 条；
- 还有隐藏时渲染 `<button data-row-key="overflow:<groupKey>" aria-expanded="false">展开其余 N 个会话</button>`；
- 点一次把水位线加 5；剩余 ≤ 5 时一次设成 `Infinity` 全部显示；
- 全部显示后该按钮仍在，变成 `aria-expanded="true"` 的「收起」，点它会把水位线删掉重新折叠；
- 水位线只存在组件 `useState` 里，不持久化。

插件（`client.js`）做三件事：

1. 用 `MutationObserver` 观察整个文档，找 `button[data-row-key^="overflow:"]` 且 `aria-expanded="false"`、可见、未禁用的按钮，直接调用它的 `.click()`（走官方 React onClick，等价于人手点）。每次点击后等 40ms 让 React 提交，再继续下一轮，直到没有可展开的按钮。
2. 在 `<html>` 上挂 `data-dsh-ae-enabled="true"`，配合一条 CSS 规则把 `aria-expanded="true"` 的官方溢出按钮（「收起」）隐藏；开关关闭或插件卸载时移除该属性，按钮立刻回来。
3. 在 `settings.general.item` 槽位注册一行设置，显示说明、当前状态和开关。

保护措施：

- 点击有单次连续上限（2000 次）和“点了没反应”重试上限（12 次），按钮一直不变化就放弃这一批，等 DOM 真正变化后再继续，不会空转猛点。
- 只点官方自己的按钮，不伪造 React 事件，不直接改组件状态。
- 引擎与设置挂载都有 try/catch；拿不到 slot / locale 时只是没有设置行，不会让前端启动失败。

## 文件

| 文件 | 作用 |
|---|---|
| `package.json` | 包清单：`name`、`dsh.bundle.patch`、`dsh.client`（`platform: web`、`immediately: true`）、`exports["./client"]` |
| `cordis.patch.yml` | bundle 声明：把本插件作为一条 entry 插入 profile |
| `index.js` | 宿主半部：空实现，只让 `dsh-client-modules` 扫描到本包 |
| `client.js` | 浏览器半部：自动展开引擎 + 隐藏「收起」+ 设置行（无构建步骤，直接是 `window.__ModuleLoader__.load` 格式） |
| `test/test-client.mjs` | 离线测试：用 Node 内置 `vm` 和假 DOM 驱动 `client.js`，无需安装依赖。运行：`node test/test-client.mjs .` |
| `README.md` | 本说明 |

## 测试

`test/test-client.mjs` 覆盖 9 个场景，全部通过：

1. 初次加载：84 条折叠会话 → 16 次自动点开，全部显示；
2. 开启时「收起」按钮被 CSS 隐藏，关闭时恢复；
3. 刷新/组件重挂后再次自动全部展开；
4. 运行中新会话导致折叠重现时自动继续展开；
5. 开关可逆：关闭不点、开启立即展开；
6. 关闭状态持久化到 localStorage；
7. 按钮卡住时有限重试（12 次）后放弃，不无限点击；
8. 设置行注册、中英文文案与开关交互；
9. 卸载时停掉观察器、定时器与根标记。

## 真实界面验证

在 DSH 0.3.0-rc.5 桌面版的 `desktop` profile 上实测：

- 安装后侧边栏立即自动展开：工作区会话由原来的 5 条 +「展开其余 85 个会话」变为全部列出，「展开其余」按钮消失；「收起」按钮被隐藏。
- 设置 → 通用设置 → 常规出现「历史会话自动全部展开」开关，默认开启，状态显示「已开启 · 已全部展开，不再折叠收起」。
- 关闭开关：状态变「已关闭 · 恢复官方默认」，官方「展开其余 N 个会话」按钮重新出现。
- 重新开启：状态回到「已开启 · 已全部展开」，列表再次自动全部展开。
- 刷新页面（Ctrl+R）：插件重新加载后仍自动全部展开，「展开其余」残留 0 个。

## 已知边界

- 依赖官方会话树的两个结构标记：`data-row-key` 以 `overflow:` 开头、`aria-expanded` 表示展开/收起；另有带哈希的 `_sessionOverflowButton` 类名兜底。DSH 以后大改这部分 DOM 时插件可能失效（表现为恢复官方默认，不会弄坏界面）。
- 只影响侧边栏工作区列表的折叠；「搜索会话」结果、已归档列表的筛选不受影响。
- 会话很多（上百条）时首次展开要连点多次，每次 40ms，全部展开约需 1 秒左右；这是官方逐次 +5 的机制决定的，属正常现象。
- 插件只是替你点开，不修改、不删除任何会话数据。

## 许可

MIT

---

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
