/**
 * dsh-auto-expand-sessions · 客户端半部
 *
 * 问题：官方侧边栏（@deepseek-ai/dsh-client-ui-workspace）每个工作区默认只显示
 * 前 5 条非空历史会话，其余收在「展开其余 N 个会话」按钮里，点一次只多显示 5 条，
 * 而且这个“水位线”只存在组件内存里，刷新或重开又会缩回去；全部展开后还会留一个
 * 「收起」按钮，手滑一点又缩回去。
 *
 * 做法（纯客户端、非侵入）：
 *   1. 用 MutationObserver 盯住侧边栏会话树里官方渲染的溢出按钮
 *      `button[data-row-key^="overflow:"]`（另有 class 兜底），
 *      只要它处于 aria-expanded="false"（「展开其余 N 个会话」），就按官方自己的
 *      onClick 语义点开；每次只点一下，等 React 提交后再看，直到全部显示。
 *   2. 全部展开后官方按钮仍在，变成 aria-expanded="true" 的「收起」。插件开启时
 *      用一条 CSS 规则把它隐藏，所以不会再被折叠回去；关掉开关这条规则立即失效。
 *   3. 新会话产生、切换工作区、折叠后重新打开、页面重载……只要「展开其余」按钮
 *      再出现，观察器会再次自动点开，所以是“一直展开”。
 *   4. 不删节点、不改 React props、不碰官方文件；关闭开关即恢复官方默认行为。
 *
 * 开关存 localStorage（键 dsh-auto-expand-sessions:v1），默认开启。
 * 设置页入口：设置 → 通用设置 → 常规（settings.general.item）。
 */

(function () {
	'use strict';

	function registerClient() {
		window.__ModuleLoader__.load({
			// factory id 必须等于 package.json 的 name，否则模块表找不到工厂。
			id: 'dsh-auto-expand-sessions',
			factory: function (require) {
				var React = require('react');
				var h = React.createElement;

				var ID = 'dsh-auto-expand-sessions';
				var NS = 'dsh-auto-expand-sessions';
				var STORE_KEY = 'dsh-auto-expand-sessions:v1';
				var STYLE_ID = 'dsh-auto-expand-sessions-style';
				/** 挂在 <html> 上的总开关标记，隐藏「收起」按钮的 CSS 只认它。 */
				var ROOT_ATTR = 'data-dsh-ae-enabled';

				/**
				 * 官方溢出按钮的稳定结构标记：WorkspaceBrowser 给每个分组渲染
				 * <button data-row-key={`overflow:${group.key}`} aria-expanded={...}>。
				 * class 名带构建哈希，只作旧版/兜底。
				 */
				var OVERFLOW_SELECTOR = 'button[data-row-key^="overflow:"], button[class*="_sessionOverflowButton"]';

				/** 单次连续展开的安全上限，防止官方行为变化时无限点击。 */
				var MAX_BURST_CLICKS = 2000;
				/** 点了按钮签名却一直不变时，最多重试几次就放弃（等 DOM 真正变化再重启）。 */
				var MAX_STALLS = 12;
				/** 点击后至少等这么久再扫描，避免 React 还没提交时重复点同一个按钮。 */
				var CLICK_SETTLE_MS = 40;

				// ── 文案 ───────────────────────────────────────────────────────
				var DICT = {
					zh: {
						title: '历史会话自动全部展开',
						description: '侧边栏每个工作区默认只显示前 5 个会话，其余要点很多次「展开其余 N 个会话」。开启后自动帮你全部点开，并隐藏「收起」按钮，不再折叠回去；新会话出现、切换工作区或刷新页面后也会保持全部展开。关闭即恢复官方默认。',
						statusOn: '已开启 · 出现折叠会话时会自动展开',
						statusExpanding: '正在展开历史会话…',
						statusDone: '已开启 · 已全部展开，不再折叠收起',
						statusOff: '已关闭 · 恢复官方默认（每个工作区先显示 5 个会话）',
						switchLabel: '历史会话自动全部展开',
					},
					en: {
						title: 'Always expand all session history',
						description: 'Each workspace in the sidebar shows only the first 5 sessions by default and hides the rest behind "Show N more sessions". When enabled, this plugin clicks through them automatically and hides the "Show less" button so the list never collapses back — after new sessions, workspace switches, or reloads. Turn it off to restore the stock behaviour.',
						statusOn: 'On · collapsed sessions will be expanded automatically',
						statusExpanding: 'Expanding session history…',
						statusDone: 'On · fully expanded; the list will not collapse',
						statusOff: 'Off · stock behaviour (first 5 sessions per workspace)',
						switchLabel: 'Always expand all session history',
					},
				};

				// ── 轻量状态仓库（设置页开关与引擎共用）─────────────────────────
				var listeners = new Set();
				var state = { enabled: true, clicks: 0, expanding: false };
				var snapshot = { enabled: true, clicks: 0, expanding: false };

				function publish() {
					snapshot = { enabled: state.enabled, clicks: state.clicks, expanding: state.expanding };
					listeners.forEach(function (listener) {
						try { listener(); } catch (error) { /* 单个订阅者出错不影响引擎 */ }
					});
				}

				function subscribe(listener) {
					listeners.add(listener);
					return function () { listeners.delete(listener); };
				}

				function getSnapshot() { return snapshot; }

				function loadPrefs() {
					try {
						var raw = window.localStorage.getItem(STORE_KEY);
						if (raw === null) return;
						var parsed = JSON.parse(raw);
						if (parsed && typeof parsed.enabled === 'boolean') state.enabled = parsed.enabled;
					} catch (error) { /* 坏数据或隐私模式：用默认值（开启） */ }
				}

				function savePrefs() {
					try {
						window.localStorage.setItem(STORE_KEY, JSON.stringify({ enabled: state.enabled }));
					} catch (error) { /* 写不进去则本次页面内仍然生效 */ }
				}

				// ── 自动展开引擎 ──────────────────────────────────────────────
				var started = false;
				var observer = null;
				var scanTimer = 0;
				var lastSignature = '';
				var gaveUpSignature = '';
				var stalls = 0;
				var burstClicks = 0;
				var settleUntil = 0;

				function clearTimers() {
					if (scanTimer) { clearTimeout(scanTimer); scanTimer = 0; }
				}

				function scheduleSoon(delayMs) {
					if (!started || !state.enabled) return;
					if (scanTimer) return;
					scanTimer = window.setTimeout(function () {
						scanTimer = 0;
						runScan();
					}, Math.max(0, delayMs));
				}

				/** 把隐藏「收起」按钮的 CSS 总开关同步到 <html>。 */
				function syncRootFlag() {
					try {
						var root = document.documentElement;
						if (!root) return;
						if (state.enabled) root.setAttribute(ROOT_ATTR, 'true');
						else root.removeAttribute(ROOT_ATTR);
					} catch (error) { /* 没有 documentElement 时忽略 */ }
				}

				function isExpandableOverflow(button) {
					// aria-expanded === 'false'：仍是「展开其余 N 个会话」；true（收起）或缺失一律不点。
					if (button.getAttribute('aria-expanded') !== 'false') return false;
					if (button.disabled) return false;
					// 只处理真正渲染出来的（非 display:none 的隐藏副本）。
					if (typeof button.getClientRects === 'function' && button.getClientRects().length === 0) return false;
					return true;
				}

				function overflowButtons() {
					var all;
					try { all = document.querySelectorAll(OVERFLOW_SELECTOR); } catch (error) { return []; }
					var result = [];
					for (var i = 0; i < all.length; i++) {
						if (isExpandableOverflow(all[i])) result.push(all[i]);
					}
					return result;
				}

				function signatureOf(list) {
					var parts = [];
					for (var i = 0; i < list.length; i++) {
						var b = list[i];
						parts.push((b.getAttribute('data-row-key') || '') + '#' + String(b.textContent || '').trim());
					}
					return parts.join('|');
				}

				function resetProgress() {
					lastSignature = '';
					gaveUpSignature = '';
					stalls = 0;
					burstClicks = 0;
				}

				function runScan() {
					if (!started || !state.enabled) return;
					var now = Date.now();
					if (now < settleUntil) { scheduleSoon(settleUntil - now); return; }

					var list = overflowButtons();
					if (list.length === 0) {
						if (state.expanding) { state.expanding = false; publish(); }
						resetProgress();
						return;
					}

					var signature = signatureOf(list);
					if (signature === gaveUpSignature) return;
					if (signature === lastSignature) stalls += 1;
					else { stalls = 0; lastSignature = signature; }
					if (stalls >= MAX_STALLS) {
						// 点了这么多次按钮都没变化：放弃这一批，等 DOM 真正变化（签名不同）再重启。
						gaveUpSignature = signature;
						stalls = 0;
						return;
					}
					if (burstClicks >= MAX_BURST_CLICKS) {
						// 极端情况：按钮一直变但不收敛。暂停一会儿再继续，避免占满主线程。
						burstClicks = 0;
						settleUntil = now + 1500;
						scheduleSoon(1500);
						return;
					}

					if (!state.expanding) state.expanding = true;
					for (var i = 0; i < list.length; i++) {
						try {
							list[i].click();
							state.clicks += 1;
							burstClicks += 1;
						} catch (error) { /* 单个按钮失败不拦其它 */ }
					}
					publish();
					settleUntil = Date.now() + CLICK_SETTLE_MS;
					scheduleSoon(CLICK_SETTLE_MS);
				}

				function onMutations() {
					if (!started || !state.enabled) return;
					var now = Date.now();
					if (now < settleUntil) { scheduleSoon(settleUntil - now); return; }
					// 合并同一帧内的多次变动；流式输出期间 DOM 变动频繁，不必每个变动都查。
					scheduleSoon(0);
				}

				function startEngine() {
					if (started) return;
					started = true;
					loadPrefs();
					syncRootFlag();
					publish();
					if (typeof MutationObserver === 'function') {
						observer = new MutationObserver(onMutations);
						observer.observe(document.documentElement || document.body, {
							childList: true,
							subtree: true,
							characterData: true,
							attributes: true,
							attributeFilter: ['aria-expanded', 'data-row-key'],
						});
					}
					if (typeof window.addEventListener === 'function') {
						window.addEventListener('storage', onStorage);
					}
					scheduleSoon(0);
				}

				function stopEngine() {
					started = false;
					clearTimers();
					settleUntil = 0;
					if (observer) { try { observer.disconnect(); } catch (error) { /* ignore */ } observer = null; }
					if (typeof window.removeEventListener === 'function') {
						window.removeEventListener('storage', onStorage);
					}
					try {
						if (document.documentElement) document.documentElement.removeAttribute(ROOT_ATTR);
					} catch (error) { /* ignore */ }
				}

				function onStorage(event) {
					if (event && event.key === STORE_KEY) {
						loadPrefs();
						syncRootFlag();
						publish();
						if (state.enabled) { resetProgress(); scheduleSoon(0); }
					}
				}

				function setEnabled(next) {
					var value = next === true;
					if (state.enabled === value) return;
					state.enabled = value;
					savePrefs();
					syncRootFlag();
					if (value) {
						resetProgress();
						settleUntil = 0;
						publish();
						scheduleSoon(0);
					} else {
						clearTimers();
						settleUntil = 0;
						state.expanding = false;
						resetProgress();
						publish();
					}
				}

				// ── 样式（设置页一行 + 隐藏「收起」按钮）────────────────────────
				function injectStyle() {
					if (typeof document === 'undefined' || !document.head) return;
					if (document.getElementById(STYLE_ID)) return;
					var style = document.createElement('style');
					style.id = STYLE_ID;
					style.textContent = [
						/* 插件开启时，把已全部展开后出现的「收起」按钮藏起来：列表不再被折叠回去。 */
						'html[' + ROOT_ATTR + '="true"] button[data-row-key^="overflow:"][aria-expanded="true"],' +
						'html[' + ROOT_ATTR + '="true"] button[class*="_sessionOverflowButton"][aria-expanded="true"]{display:none!important;}',
						'.dsh-ae-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));}',
						'.dsh-ae-text{min-width:0;flex:1 1 auto;}',
						'.dsh-ae-title{font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary,inherit);}',
						'.dsh-ae-desc{margin-top:4px;color:var(--dsw-alias-label-secondary,#8b909a);font-size:12px;line-height:18px;}',
						'.dsh-ae-status{margin-top:6px;color:var(--dsw-alias-label-tertiary,#8b909a);font-size:12px;line-height:18px;}',
						'.dsh-ae-status[data-on="true"]{color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
						'.dsh-ae-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3,#c9ced6);cursor:pointer;transition:background 120ms ease;}',
						'.dsh-ae-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary,#4d6bfe);}',
						'.dsh-ae-switch:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:2px;}',
						'.dsh-ae-thumb{display:block;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-primary-foreground,#fff);transition:transform 120ms ease;}',
						'.dsh-ae-switch[aria-checked="false"] .dsh-ae-thumb{background:var(--dsw-alias-switch-thumb,#fff);}',
						'.dsh-ae-switch[aria-checked="true"] .dsh-ae-thumb{transform:translateX(16px);}',
					].join('\n');
					document.head.appendChild(style);
				}

				// ── 设置页一行 ────────────────────────────────────────────────
				/** apply() 里由 locale 绑定换成真翻译函数；没绑上时用内置中文。 */
				var translate = function (key, params) { return format(DICT.zh[key] || key, params); };

				function format(text, params) {
					if (!params) return text;
					return String(text).replace(/\{(\w+)\}/g, function (match, name) {
						return params[name] !== undefined ? String(params[name]) : match;
					});
				}

				function bindLocale(locale) {
					return function (key, params) {
						var active = '';
						try {
							if (locale && typeof locale.getSnapshot === 'function') {
								active = String((locale.getSnapshot() || {}).active || '');
							}
						} catch (error) { /* 读不到就用中文 */ }
						var isZh = active === '' || active.toLowerCase().indexOf('zh') === 0;
						var table = isZh ? DICT.zh : DICT.en;
						var text = table[key] !== undefined ? table[key] : (DICT.zh[key] !== undefined ? DICT.zh[key] : key);
						return format(text, params);
					};
				}

				function readService(ctx, name) {
					try {
						if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
							var value = ctx.reflect.get(name);
							if (value !== undefined) return value;
						}
					} catch (error) { /* 老宿主没有 reflect */ }
					try {
						if (ctx && typeof ctx.get === 'function') return ctx.get(name);
					} catch (error) { /* 没 inject 声明时 get 会抛 */ }
					return undefined;
				}

				function useStoreSnapshot() {
					if (typeof React.useSyncExternalStore === 'function') {
						return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
					}
					var pair = React.useState(getSnapshot);
					var value = pair[0];
					var setValue = pair[1];
					React.useEffect(function () {
						return subscribe(function () { setValue(getSnapshot()); });
					}, []);
					return value;
				}

				function AutoExpandRow() {
					var snap = useStoreSnapshot();
					var statusKey = !snap.enabled ? 'statusOff' : (snap.expanding ? 'statusExpanding' : (snap.clicks > 0 ? 'statusDone' : 'statusOn'));
					var control = h('button', {
						type: 'button',
						role: 'switch',
						'aria-checked': snap.enabled,
						'aria-label': translate('switchLabel'),
						className: 'dsh-ae-switch',
						onClick: function () { setEnabled(!snap.enabled); },
					}, h('span', { className: 'dsh-ae-thumb' }));
					return h('div', { className: 'dsh-ae-row', 'data-dsh-auto-expand': 'row' },
						h('div', { className: 'dsh-ae-text' },
							h('div', { className: 'dsh-ae-title' }, translate('title')),
							h('div', { className: 'dsh-ae-desc' }, translate('description')),
							h('div', { className: 'dsh-ae-status', 'data-on': String(snap.enabled), role: 'status' }, translate(statusKey))),
						control);
				}

				/**
				 * 挂设置行。作为 scoped inject 回调，slots / locale 到齐才会被调；
				 * 不把依赖写成模块顶层 inject，避免某个服务缺席时整条 web entry 起不来。
				 */
				function mountSettings(sub) {
					var locale = readService(sub, 'locale');
					translate = bindLocale(locale);
					var slots = readService(sub, 'slots');
					if (!slots || typeof slots.inject !== 'function') return;
					var registerRow = function () {
						return slots.inject('settings.general.item', function () {
							return slots.register({ name: 'settings.general.item', id: ID, order: 60 }, AutoExpandRow);
						});
					};
					try {
						if (typeof sub.effect === 'function') sub.effect(registerRow);
						else registerRow();
					} catch (error) {
						console.warn('[dsh-auto-expand-sessions] settings row not mounted', error);
					}
				}

				function apply(ctx) {
					try {
						injectStyle();
						startEngine();
						ctx.effect(function () {
							return function () { stopEngine(); };
						});
					} catch (error) {
						console.warn('[dsh-auto-expand-sessions] expand engine did not start', error);
					}
					try {
						if (typeof ctx.inject === 'function') ctx.inject(['slots', 'locale'], mountSettings);
						else mountSettings(ctx);
					} catch (error) {
						console.warn('[dsh-auto-expand-sessions] settings row not mounted', error);
					}
					// 诊断句柄：只读状态 + 手动触发一次扫描，便于排查，不参与功能。
					try {
						window.__dshAutoExpandSessions = {
							getSnapshot: getSnapshot,
							scanNow: function () { resetProgress(); settleUntil = 0; scheduleSoon(0); },
							setEnabled: setEnabled,
						};
					} catch (error) { /* ignore */ }
				}

				return { name: ID, apply: apply };
			},
		});
	}

	try {
		registerClient();
	} catch (error) {
		// 同一份字节被重复求值或 id 已注册时 load() 会抛；别连累界面其余部分。
		console.warn('[dsh-auto-expand-sessions] client bundle did not register', error);
	}
})();
