/**
 * dsh-session-branch-tree — 浏览器半边。
 *
 * 在 workspace 行上补一个「分支」按钮（DOM 装饰，类名复用旁边官方按钮，
 * 因此尺寸/颜色/hover 全部继承官方样式），点开用官方 Modal 展示分支树。
 *
 * 血缘（父子关系）：**本地文件是唯一入口**。
 *
 * 文件：~/.dsh/session-branch-tree/lineage.json
 *   { version, generatedAt, parents: { <子会话id>: { parentId, source, at } } }
 *
 * 生命周期（宿主半边负责，客户端只经 GET/POST /lineage 访问）：
 *   - 首次启动文件不存在 → 宿主后台全量扫描一次日志并写入：
 *       source "log"  —— 日志头 parentSession（子代理会话 37/37、
 *                        10-31 前手动 fork 5/5；11 月后桌面会话没有）；
 *       source "seed" —— isSeeded 会话的日志前缀继承 + 最长公共前缀还原
 *                        （11 月后桌面会话没有官方父标签，血缘由此而来，
 *                        实测需求工作区 22/26 条由此还原）；
 *   - 文件已存在 → 只加载，不再扫描；
 *   - 对父子关系的修改（fork 等）→ POST /lineage 只写这个文件。
 *
 * 客户端弹框的父子关系**只读这份文件**；
 * 官方快照 parentId 与 localStorage 历史记录仅在文件缺条时兜底。
 *
 * 轮数与创建时间仍来自宿主 `/turns`：宿主读会话日志数 `turn/end`、
 * 取日志头 `createdAt`，浏览器只负责渲染，不做任何推断。
 *
 * 轮数与创建时间同样来自宿主 `/turns`：宿主读会话日志数 `turn/end`、
 * 取日志头 `createdAt`，浏览器只负责渲染，不做任何推断。
 *
 * 设计对照：本条 UI 的排版 token 全部取自官方 ui-workspace
 *   - 行高 32px / 字号 13.5px / 圆角 7px / 灰阶 #1F2328..#BFC4C9
 *   - 缩进 24px 每层，封顶 5 层（120px），L5 之后每层 +8px 并用 L6/L7 徽标
 *   - fork 标记用行内胶囊「fork @ T10」
 *   - 菜单锚定 ⋯ 按钮左缘，向下展开，越界自动翻转
 *
 * @module dsh-session-branch-tree
 */

window.__ModuleLoader__.load({
	id: "dsh-session-branch-tree",
	factory: (require) => {
		const module = { exports: {} };
		const exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const primitives = (() => {
			try {
				return require("@deepseek-ai/dsh-client-ui-primitives") ?? {};
			} catch {
				return {};
			}
		})();
		/**
		 * 官方原语。
		 *
		 * 能复用的直接用，不重写：
		 *   - Modal          弹框外壳（焦点陷阱 / Esc / 遮罩）
		 *   - Menu           菜单容器，自带 portal + 边界翻转 + 键盘走位
		 *   - MenuItemButton 菜单行，官方样式与快捷键渲染
		 *   - SegmentedTabs  顶部 Tab
		 *   - Tooltip        悬停提示
		 *   - relativeTime   相对时间文案（「3分钟前」）
		 */
		const pick = (name) => (typeof primitives[name] === "function" ? primitives[name] : undefined);
		const Modal = pick("Modal");
		const Menu = pick("Menu");
		const MenuItemButton = pick("MenuItemButton");
		const SegmentedTabs = pick("SegmentedTabs");
		const Tooltip = pick("Tooltip");
		const RiskConfirmation = pick("RiskConfirmation");
		const Button = pick("Button");
		const Toast = pick("Toast");
		const writeClipboard = typeof primitives.writeClipboard === "function" ? primitives.writeClipboard : undefined;
		const useDismissOnOutsidePointer =
			typeof primitives.useDismissOnOutsidePointer === "function" ? primitives.useDismissOnOutsidePointer : undefined;
		const officialRelativeTime =
			typeof primitives.relativeTime === "function" ? primitives.relativeTime : undefined;

		const PLUGIN_ID = "dsh-session-branch-tree";
		/**
		 * 调试日志开关。
		 *
		 * 平时关闭：控制台保持干净（用户明确要求移除输出）。
		 * 排查问题时改成 true 再重载页面，info 级日志会重新出现 ——
		 * 错误仍然走 console.warn / console.error，不受这个开关影响。
		 */
		const DEBUG = false;
		/** info 级调试日志：仅 DEBUG 打开时输出。 */
		function logDebug(...args) {
			if (DEBUG) logDebug(...args);
		}

		const STYLE_ID = "dsh-session-branch-tree/styles";
		const ROW_PREFIX = "workspace:";

		/**
		 * fork 血缘记录的存储键。
		 *
		 * 为什么需要它：DSH 从 2026-11 起，fork 出来的会话 header 里**不再写
		 * `parentSession`**（实测本机 10-31 之前的 23 个 fork 有，11-05 之后的
		 * 24 个全部没有）。字段丢了就再也补不回来——除非在 fork 发生的那一刻
		 * 自己记一条。
		 *
		 * 所以这里挂一个「当时记录」的钩子：fork 成功时立刻把 (子 id → 父 id)
		 * 写进 localStorage。存的是事实，不是推断，不需要扫描日志、不需要解压、
		 * 不需要服务。
		 *
		 * 结构：`{ "<childSessionId>": { parentId, at } }`
		 */
		const LINEAGE_KEY = "dsh.session-branch.lineage.v1";

		/**
		 * 读出已记录的 fork 血缘。
		 * @returns {Record<string, { parentId: string, at: number }>} 子 id → 记录。
		 */
		function readLineage() {
			try {
				const raw = window.localStorage.getItem(LINEAGE_KEY);
				if (raw === null) return {};
				const parsed = JSON.parse(raw);
				return parsed !== null && typeof parsed === "object" ? parsed : {};
			} catch {
				return {};
			}
		}

		/** 正在写入中的子会话，用于压制同一次 fork 的重复 POST（并发写会导致 500）。 */
		const lineagePending = new Set();

		/**
		 * 记录一条 fork 血缘（子 → 父）。
		 *
		 * 0.3.0 起**只写血缘文件**：POST 给宿主，宿主合并进
		 * lineage.json 并落盘——这是「对父子关系的修改只改这个文件」的
		 * 唯一通道。本地不再写 localStorage（历史记录仅作只读兜底）。
		 * @param {string} childId - 新 fork 出的会话 id。
		 * @param {string} parentId - 来源会话 id。
		 */
		function recordLineage(childId, parentId) {
			if (typeof childId !== "string" || typeof parentId !== "string") return;
			if (childId === "" || parentId === "" || childId === parentId) return;
			const childBare = childId.replace(/^session-/, "");
			// 首次为准：文件里已有的子会话不覆盖（fork 只发生一次）
			if (lineageFile.has(childBare)) return;
			if (lineagePending.has(childBare)) return;
			lineagePending.add(childBare);
			const payload = { childId, parentId };
			fetch(LINEAGE_URL, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload),
			})
				.then((response) => {
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					lineageFile.set(childBare, {
						parentId: parentId.replace(/^session-/, ""),
						source: "manual",
					});
					logDebug(`[${PLUGIN_ID}] 已记录 fork 血缘：${childBare.slice(0, 8)} ← ${parentId.replace(/^session-/, "").slice(0, 8)}`);
				})
				.catch((error) => {
					console.warn(`[${PLUGIN_ID}] fork 血缘写入文件失败（下次打开弹框会重试拉取）`, error);
				})
				.finally(() => {
					lineagePending.delete(childBare);
				});
		}

		/** 每层缩进（px）。 */
		const STEP = 24;
		/** 缩进封顶层数：到这一层为止仍按满 STEP 缩进。 */
		const CAP = 5;
		/**
		 * 封顶（L5 之后）每一层的微缩进（px）。
		 *
		 * 现在 = STEP：L6 及更深**与 L0–L5 用同一阶梯**，不再递减。
		 *
		 * 历史：早期为省宽度设成 8px（比 STEP 24 小得多），
		 * 结果深层那几级的左边界几乎挤在一起，和浅层的视觉节奏断裂 ——
		 * 用户明确要求「L6 开始不要减少缩进，与 L0–L5 一致」。
		 *
		 * ⚠️ 竖线（.rail）、拐角（.corner）、内容缩进（padding-left）三者
		 * **必须共用 indentOf()**，否则线会和缩进脱开。
		 */
		const TAIL_STEP = STEP;

		/**
		 * 树线列相对「上一层内容起点」的偏移（px）。
		 *
		 * 决定竖线/折角落在哪一列，也决定折角横臂有多长：
		 *   横臂 = (8 + indentOf(depth)) - treeColumnX(depth)
		 *        = 8 + STEP - TREE_OFFSET
		 *
		 * 取 12：STEP=24 → 横臂 20px，与原版视觉接近且线条连续。
		 * 改这个值必须同步 .blk .corner 的 width（见样式里的注释）。
		 */
		const TREE_OFFSET = 12;

		/**
		 * 第 depth 层的缩进量（px，不含左侧 8px 基础内边距）。
		 *
		 * 唯一的缩进口径：行内容、树竖线、拐角全部从这里取，
		 * 保证「线落在哪一列」与「内容从哪开始」永远对得上。
		 *
		 * 现在 TAIL_STEP === STEP，所以 L6 之后与浅层同阶梯；
		 * 两个分支写成同一个式子即可，保留函数是为了后续好调整。
		 *
		 * @param {number} depth - 可见层级（0 = 根）。
		 * @returns {number} 缩进像素。
		 */
		function indentOf(depth) {
			return depth * STEP;
		}

		/**
		 * 第 depth 层「树线列」的 x 坐标（相对行盒左缘，= 容器坐标）。
		 *
		 * 这是 .rail（竖线）与 .corner（折角）**共用的唯一口径** ——
		 * 两者必须落在同一列，否则线条会在行与行之间断开。
		 *
		 * 为什么是 indentOf(depth - 1)：
		 *   第 depth 层的分支是从**上一层**那个节点引出来的，
		 *   所以它的折角竖线要落在上一层的内容起点右侧一点，
		 *   而上面第 depth-1 层那一行的竖线（rail）也必须在这同一 x。
		 *
		 * 用 span 表示：
		 *   depth=1 → x = 0*STEP + C   （挂在根下面，根那一列不画线）
		 *   depth=2 → x = 1*STEP + C
		 * 于是 L(d) 行的 corner 与 L(d-1) 行下挂的 rail 天然同列。
		 *
		 * @param {number} depth - 可见层级（≥1）。
		 * @returns {number} x 坐标（px）。
		 */
		function treeColumnX(depth) {
			return indentOf(depth - 1) + TREE_OFFSET;
		}

		/**
		 * 宿主半边的轮数接口。
		 *
		 * 为什么需要它：轮数在客户端的正规位置是
		 * `projectionValues.sessionStats.val.turns`，但那个投影是**懒加载**的 ——
		 * 只有打开过的会话才会下发。实测本机 `dsh-plugins` 工作区 106 个会话
		 * 在投影缓存里命中 **0**，所以只有当前正在看的那一条有轮数，其余全是 0 轮。
		 *
		 * 宿主半边（index.js）直接读会话日志、数 `turn/end` 事件，
		 * 与官方 `sessionStats.val.turns` 口径一致（实测同一会话都是 13）。
		 */
		const TURNS_URL = "/plugins/dsh-session-branch-tree/turns";

		/**
		 * 轮数缓存：sessionId → 轮数。
		 *
		 * **模块级**（不是组件 state），原因：
		 *   1. 关掉弹框再打开时立刻有值，不用重新等一轮请求；
		 *   2. 弹框初始挂载时数据会抖动几轮，请求结果写这里不会丢。
		 *
		 * 只增不减：会话轮数只会增长，旧值过期最多显示得少一点，不会错。
		 */
		const turnsCache = {};
		/**
		 * 血缘文件缓存——父子关系**唯一入口**的本地映射。
		 *
		 * 键 = 子会话 id（裸 uuid），值 = { parentId, source }；
		 * 内容来自 GET /lineage（宿主启动时生成/加载的 lineage.json）。
		 * source: "log"（日志头 parentSession）/ "seed"（isSeeded 前缀继承
		 * + LCP 还原，11 月后桌面会话的主来源）/ "manual"（POST 写入）。
		 *
		 * 文件缺条 = 该会话没有已知父（根）——文件是唯一入口，缺条即根。
		 */
		const lineageFile = new Map();
		/** 血缘文件是否已就绪（宿主首次扫描完成后为 true）。 */
		let lineageReady = false;
		/**
		 * 子代理子支计数：父会话 id（裸 uuid）→ 数量。
		 *
		 * 来自血缘文件里 origin="subagent" 的条目（宿主扫描时从子会话日志头
		 * 的 origin 字段记录）。子代理会话不在官方快照里、弹框不渲染它们的行，
		 * 这个计数让主线会话能显示「挂了几个子代理」。
		 */
		const subagentCounts = new Map();
		/** 血缘接口（宿主半边注册）。 */
		const LINEAGE_URL = "/plugins/dsh-session-branch-tree/lineage";
		/**
		 * 拉取血缘文件。模块加载时调用一次；失败则在每次打开弹框时重试。
		 * @returns {Promise<void>}
		 */
		async function fetchLineage() {
			try {
				const response = await fetch(LINEAGE_URL, { headers: { accept: "application/json" } });
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const payload = await response.json();
				const parents = payload?.parents;
				lineageFile.clear();
				subagentCounts.clear();
				if (parents !== null && typeof parents === "object") {
					for (const [id, entry] of Object.entries(parents)) {
						if (entry === null || typeof entry !== "object") continue;
						if (typeof entry.parentId === "string" && entry.parentId !== "") {
							const bareId = id.replace(/^session-/, "");
							const parentBare = entry.parentId.replace(/^session-/, "");
							lineageFile.set(bareId, {
								parentId: parentBare,
								source: typeof entry.source === "string" ? entry.source : "manual",
							});
							if (entry.origin === "subagent") {
								subagentCounts.set(parentBare, (subagentCounts.get(parentBare) || 0) + 1);
							}
						}
					}
				}
				lineageReady = payload?.ready === true;
				logDebug(`[${PLUGIN_ID}] 血缘文件已加载：${lineageFile.size} 条（ready=${lineageReady}）`);
			} catch (error) {
				console.warn(
					`[${PLUGIN_ID}] 血缘文件拉取失败（父子关系退回官方快照兜底）：${String(error?.message ?? error)}`,
				);
			}
		}
		/**
		 * 「这份轮数对应会话的哪一版」记号：sessionId → 当时的 `lastUpdated`。
		 *
		 * 增量检索就是靠它：会话只要**没有新轮次**，`lastUpdated` 就不会变，
		 * 那么存档里的轮数依然正确，根本不必再问宿主。只有
		 * `lastUpdated > 记录的 lastUpdated` 的会话才是「有更新的会话」。
		 *
		 * 为什么这个判据成立：`lastUpdated` 由宿主在每轮结束时刷新，
		 * 而轮数也只在同一时刻增长 —— 两者同源，不会互相漂移。
		 */
		const turnsUpdatedAt = {};
		/**
		 * 本地存档键：轮数落盘到 localStorage。
		 *
		 * 为什么必须落盘：宿主算轮数要读日志 + 解压，106 个会话首轮要等几秒；
		 * 而 page reload 会把模块级 cache 清空 —— 用户看到的就是「每次打开都要等」。
		 * 存下来之后，弹框**第一帧**就有数字，请求退化成后台增量刷新。
		 */
		const TURNS_STORE_KEY = "dsh.session-branch.turns.v1";
		/** 存档条数上限，防无限膨胀（一个工作区正常只有几十上百条）。 */
		const TURNS_STORE_MAX = 4000;
		/** 存档写入节流：分块回填时每块都会触发，合并成一次写盘。 */
		const TURNS_SAVE_DEBOUNCE_MS = 400;
		/** 单批发给宿主的会话数。分块才能「一批回来先显示一批」。 */
		const TURNS_CHUNK = 32;
		/** 同时在飞的批数。 */
		const TURNS_CONCURRENCY = 3;
		/** 已经发出过请求的 id 批次 → 进行中的 Promise，避免重复打宿主。 */
		const turnsInFlight = new Map();
		/** 上次成功拿到轮数的时间戳。仅用于日志/诊断。 */
		let turnsFetchedAt = 0;
		/**
		 * 上次做**全量对账**的时间戳。
		 *
		 * 单独记一个（而不是复用 turnsFetchedAt），否则只要每次打开都有
		 * 一两条会话要增量刷新，这个时间戳就会被不停地刷新，
		 * 全量对账永远轮不到 —— 增量判据万一失效就会一直失效下去。
		 */
		let turnsFullAt = 0;
		/** 连续失败批数，用于控制重试的日志噪音。 */
		let turnsFailures = 0;
		/** 存档写入的节流定时器（0 表示空闲）。 */
		let turnsSaveTimer = 0;
		/**
		 * 会话创建时间缓存：sessionId → 毫秒时间戳。
		 *
		 * 为什么单独存一份：官方**客户端**的会话摘要里没有创建时间
		 * （字段只有 id/title/blank/updatedAt/running/…），所以「创建」那一列
		 * 长期显示「–」。宿主半边顺手从日志头里读出来，随轮数一起回传。
		 *
		 * 与轮数一样落盘：不然刷新一次页面，这一列又空一截。
		 */
		const createdAtCache = {};
		/** 轮数变化的订阅者：弹框挂载时登记，用来 bump 版本号。 */
		const turnsListeners = new Set();
		/**
		 * 存档多久之后做一次全量对账（毫秒）。
		 *
		 * 平时只按「会话有更新」增量检索；但存档可能因为时钟跳变、
		 * 上次写到一半被关掉等原因不可信，所以超过这个时长就整批重新要一次。
		 * 宿主侧有 mtime 缓存，全量对账实测 5ms 级，代价可以忽略。
		 */
		const FULL_REFRESH_TTL_MS = 5 * 60 * 1000;
		/** 「无变化跳过请求」这条日志是否已经打过（避免每次渲染刷屏）。 */
		let turnsSkipLogged = false;
		/** 上次打印过的增量判断结论（只在结论变化时打印）。 */
		let turnsDecisionLogged = "";

		/**
		 * 从 localStorage 读回轮数存档。
		 *
		 * 失败（storage 被禁用、旧版本数据损坏）一律当作「没有存档」，
		 * 绝不抛错 —— 轮数是锦上添花的信息，不能因为它让弹框开不出来。
		 */
		function loadTurnsStore() {
			try {
				const raw = window.localStorage.getItem(TURNS_STORE_KEY);
				if (raw === null || raw === "") return;
				const parsed = JSON.parse(raw);
				const table = parsed?.turns;
				if (table === null || typeof table !== "object") return;
				let loaded = 0;
				for (const [id, value] of Object.entries(table)) {
					if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
					turnsCache[id] = value;
					loaded += 1;
				}
				if (typeof parsed?.at === "number" && parsed.at > 0) turnsFetchedAt = parsed.at;
				if (typeof parsed?.full === "number" && parsed.full > 0) turnsFullAt = parsed.full;
				// 会话创建时间（宿主从日志头读出来的；官方摘要里没有）
				const created = parsed?.created;
				if (created !== null && typeof created === "object") {
					for (const [id, value] of Object.entries(created)) {
						if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
						createdAtCache[id] = value;
					}
				}
				// 每个会话的「对应版本」记号；旧版存档没有这一段，读不到就当没有
				const marks = parsed?.upd;
				if (marks !== null && typeof marks === "object") {
					for (const [id, value] of Object.entries(marks)) {
						if (typeof value !== "number" || !Number.isFinite(value)) continue;
						turnsUpdatedAt[id] = value;
					}
				}
				logDebug(`[${PLUGIN_ID}] 已读取本地轮数存档：${loaded} 条`);
			} catch (error) {
				console.warn(`[${PLUGIN_ID}] 轮数存档读取失败`, error);
			}
		}

		/** 把轮数写回本地存档（节流，避免每批都写一次 JSON）。 */
		function saveTurnsStore() {
			if (turnsSaveTimer !== 0) return;
			turnsSaveTimer = globalThis.setTimeout(() => {
				turnsSaveTimer = 0;
				try {
					const ids = Object.keys(turnsCache);
					let table = turnsCache;
					if (ids.length > TURNS_STORE_MAX) {
						// 超限时只保留最近写入的那一批（Object 键按插入序排列）
						table = {};
						for (const id of ids.slice(ids.length - TURNS_STORE_MAX)) table[id] = turnsCache[id];
					}
					window.localStorage.setItem(
						TURNS_STORE_KEY,
						JSON.stringify({
							at: turnsFetchedAt,
							full: turnsFullAt,
							turns: table,
							upd: turnsUpdatedAt,
							created: createdAtCache,
						}),
					);
				} catch (error) {
					console.warn(`[${PLUGIN_ID}] 轮数存档写入失败`, error);
				}
			}, TURNS_SAVE_DEBOUNCE_MS);
		}

		/** 通知订阅者轮数变了（每批回来都会调一次，界面逐批填数）。 */
		function notifyTurns() {
			for (const listener of turnsListeners) {
				try {
					listener();
				} catch (error) {
					// 单个订阅者异常不能连累其它订阅者，也不能中断后续批次
					console.warn(`[${PLUGIN_ID}] 轮数订阅者异常`, error);
				}
			}
		}

		// 模块加载时立刻把存档读回来：弹框第一帧渲染就能拿到旧值；
		// 血缘文件也在这里拉一次（失败后每次打开弹框重试）
		loadTurnsStore();
		fetchLineage();

		/**
		 * 弹框「视图选择」的本地存档：归档筛选 + Tab。
		 *
		 * 为什么存在 localStorage 而不是组件 state：
		 * 弹框每次打开都会被宿主重新挂载（关掉再开就是一个新实例），
		 * state 全部清零 —— 用户上次选的「隐藏已归档」会莫名其妙跳回默认值。
		 * 这类「视图偏好」本来就该跟着人走，而不是跟着挂载周期走。
		 *
		 * 存一个 JSON 对象而不是两个 key：一次性读写、方便将来加字段
		 * （比如排序方式、搜索历史）。
		 */
		const VIEW_STORE_KEY = "dsh.session-branch.view.v1";
		/** 允许的取值，读回来时逐项校验，坏数据一律回默认值。 */
		const ARCHIVED_FILTER_VALUES = ["hide", "all", "only"];
		const TAB_VALUES = ["all", "confirmed", "pending"];

		/** 面板宽度的取值范围（与拖拽逻辑共用）。 */
		const PANEL_WIDTH_MIN = 520;
		const PANEL_WIDTH_MAX = 1600;
		const PANEL_WIDTH_DEFAULT = 720;

		/**
		 * 读回视图选择。
		 * @returns {{ archived: string, tab: string, width: number }} 校验过的选择。
		 */
		function readViewStore() {
			try {
				const raw = window.localStorage.getItem(VIEW_STORE_KEY);
				if (raw === null || raw === "") {
					return { archived: "all", tab: "all", width: PANEL_WIDTH_DEFAULT };
				}
				const parsed = JSON.parse(raw);
				/*
				 * 宽度要夹在合法区间内：存档可能来自更早的版本、
				 * 或者用户改过屏幕分辨率，越界的值会让弹框宽得离谱或挤成一条。
				 */
				const rawWidth = Number(parsed?.width);
				const width = Number.isFinite(rawWidth)
					? Math.min(PANEL_WIDTH_MAX, Math.max(PANEL_WIDTH_MIN, Math.round(rawWidth)))
					: PANEL_WIDTH_DEFAULT;
				return {
					archived: ARCHIVED_FILTER_VALUES.includes(parsed?.archived) ? parsed.archived : "all",
					tab: TAB_VALUES.includes(parsed?.tab) ? parsed.tab : "all",
					width,
				};
			} catch (error) {
				console.warn(`[${PLUGIN_ID}] 视图存档读取失败（回默认值）`, error);
				return { archived: "all", tab: "all", width: PANEL_WIDTH_DEFAULT };
			}
		}

		/**
		 * 写回视图选择。只改传入的字段，其余保持不变。
		 * @param {{ archived?: string, tab?: string, width?: number }} patch - 变更项。
		 */
		function saveViewStore(patch) {
			try {
				const next = { ...readViewStore(), ...patch };
				window.localStorage.setItem(VIEW_STORE_KEY, JSON.stringify(next));
			} catch (error) {
				console.warn(`[${PLUGIN_ID}] 视图存档写入失败`, error);
			}
		}

		/**
		 * 拉取一批会话的轮数（模块级，与组件生命周期无关）。
		 *
		 * 关键点：
		 *  - 同一批 id 复用同一个 Promise，弹框被宿主重挂两轮也只发一次请求；
		 *  - 无论成功失败都打印结果 —— 之前失败日志被 `cancelled` 条件吞掉，
		 *    表现是「界面安静地全是 0 轮，控制台一个字都没有」，无从排查；
		 *  - 失败时不缓存，`turnsFetchedAt` 不更新，下次开弹框会自动重试。
		 *
		 * @param {string} key - 该批 id 的指纹（就用 join 后的字符串）。
		 * @param {string[]} sessionIds - 会话 id 列表。
		 * @param {Record<string, number>} [updOf] - 本批发出时各会话的 `lastUpdated`；
		 *   请求成功后写进 `turnsUpdatedAt`，作为「这份轮数对应哪一版」的记号。
		 * @returns {Promise<boolean>} 是否成功写入缓存。
		 */
		function fetchTurnsOnce(key, sessionIds, updOf) {
			const running = turnsInFlight.get(key);
			if (running !== undefined) return running;

			const task = (async () => {
				try {
					const response = await fetch(TURNS_URL, {
						method: "POST",
						headers: { "content-type": "application/json", accept: "application/json" },
						body: JSON.stringify({ sessionIds }),
					});
					if (!response.ok) {
						// 把状态码与响应体一起打出来：404 说明宿主的 index.js 没加载
						// （宿主半边改了必须完全重启 DSH，HMR 不会重载它）。
						let detail = "";
						try {
							detail = (await response.text()).slice(0, 200);
						} catch {
							detail = "(无法读取响应体)";
						}
						throw new Error(`HTTP ${response.status} ${detail}`);
					}
					const payload = await response.json();
					const next = payload?.turns;
					if (next === null || typeof next !== "object") throw new Error("响应缺少 turns 字段");
					// 创建时间一起收下（宿主从日志头读出来的）
					const createdNext = payload?.createdAt;
					if (createdNext !== null && typeof createdNext === "object") {
						for (const [id, value] of Object.entries(createdNext)) {
							if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
							createdAtCache[id] = value;
						}
					}
					for (const [id, value] of Object.entries(next)) {
						if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
						/*
						 * 只增不减：会话轮数不会变少。分块并发时若某一批迟到，
						 * 它的旧值不能把后一批的新值改小。
						 */
						const previous = turnsCache[id];
						if (typeof previous === "number" && previous > value) continue;
						turnsCache[id] = value;
					}
					/*
					 * 记下「这批轮数对应会话的哪一版」。
					 *
					 * 用**发请求前**抓到的 `lastUpdated`，而不是现在的：
					 * 如果请求期间用户又聊了一轮，那时的轮数没被算进去，
					 * 记成旧版本才能让下次打开重新检索这一条（保守但正确）。
					 */
					if (updOf !== undefined) {
						for (const id of sessionIds) {
							const upd = updOf[id];
							if (typeof upd === "number") turnsUpdatedAt[id] = upd;
						}
					}
					turnsFetchedAt = Date.now();
					turnsFailures = 0;
					saveTurnsStore();
					notifyTurns();
					return true;
				} catch (error) {
					turnsFailures += 1;
					// 只在第一次和每 10 次打一条，避免又把控制台刷满
					if (turnsFailures === 1 || turnsFailures % 10 === 0) {
						console.warn(
							`[${PLUGIN_ID}] 轮数补齐失败（第 ${turnsFailures} 次）：${String(error?.message ?? error)}` +
								`｜接口 ${TURNS_URL} 需要宿主半边，改过 index.js 必须完全退出 DSH 再启动`,
						);
					}
					return false;
				} finally {
					turnsInFlight.delete(key);
				}
			})();

			turnsInFlight.set(key, task);
			return task;
		}

		/**
		 * 分批增量刷新一批会话的轮数。
		 *
		 * 三件事：
		 *   1. **分块**（每块 TURNS_CHUNK 个）：每块回来就落盘并 bump 一次，
		 *      界面是「逐批填数」而不是「全部算完一次性出现」；
		 *   2. **排序**：没有缓存的排前面 —— 打开弹框时最刺眼的是那一片 0，
		 *      已有旧值的行至少显示着上次的数字，可以晚一点更新；
		 *   3. **不取消**：组件卸载也让它跑完（结果写模块级 cache + 本地存档），
		 *      下次打开直接受益。
		 *
		 * @param {string[]} sessionIds - 要刷新的会话 id（调用方已经筛过「有更新」的）。
		 * @param {Record<string, number>} [updOf] - 各会话发出请求时的 `lastUpdated`。
		 * @returns {Promise<boolean>} 是否全部批次成功。
		 */
		function refreshTurns(sessionIds, updOf) {
			// 前缀 `all:` 与分批请求的 `batch:` 分开命名空间：
			// 否则 id 少到只剩一批时，两边的 key 会撞上，提前把在飞的标记删掉
			const key = `all:${sessionIds.join(",")}`;
			const running = turnsInFlight.get(key);
			if (running !== undefined) return running;

			const task = (async () => {
				const ordered = sessionIds
					.slice()
					.sort((left, right) => (left in turnsCache ? 1 : 0) - (right in turnsCache ? 1 : 0));
				const chunks = [];
				for (let index = 0; index < ordered.length; index += TURNS_CHUNK) {
					chunks.push(ordered.slice(index, index + TURNS_CHUNK));
				}
				let cursor = 0;
				let failedChunks = 0;
				const worker = async () => {
					for (;;) {
						const mine = cursor;
						cursor += 1;
						if (mine >= chunks.length) return;
						try {
							await fetchTurnsOnce(`batch:${chunks[mine].join(",")}`, chunks[mine], updOf);
						} catch (error) {
							failedChunks += 1;
							turnsFailures += 1;
							if (turnsFailures === 1 || turnsFailures % 10 === 0) {
								console.warn(
									`[${PLUGIN_ID}] 轮数补齐失败（第 ${turnsFailures} 批）：${String(error?.message ?? error)}` +
										`｜接口 ${TURNS_URL} 需要宿主半边，改过 index.js 必须完全退出 DSH 再启动`,
								);
							}
						}
					}
				};
				try {
					await Promise.all(
						Array.from({ length: Math.min(TURNS_CONCURRENCY, chunks.length) }, () => worker()),
					);
					let nonZero = 0;
					for (const id of sessionIds) {
						const value = turnsCache[id];
						if (typeof value === "number" && value > 0) nonZero += 1;
					}
					logDebug(
						`[${PLUGIN_ID}] 轮数刷新完成：${sessionIds.length} 条（${chunks.length} 批，失败 ${failedChunks} 批），其中 ${nonZero} 条 > 0`,
					);
					return failedChunks === 0;
				} finally {
					turnsInFlight.delete(key);
				}
			})();

			turnsInFlight.set(key, task);
			return task;
		}

		const h = React.createElement;
		const { useCallback, useEffect, useMemo, useRef, useState } = React;

		/**
		 * 运行期动作表，由 `apply` 填充。
		 *
		 * 弹框组件是纯函数组件，拿不到 `ctx`；把动作放在模块级对象里，
		 * 组件只按名字调用，缺失时降级，不抛错。
		 * @type {Record<string, ((session: object) => unknown) | undefined>}
		 */
		const runtimeActions = {};

		// ───────────────────────────── 样式
		const CSS = `
:root{--bg:#F7F7F8; --bg-2:#FBFBFC; --panel:#FFFFFF;
  --fg:#1F2328; --fg-2:#5C6370; --fg-3:#9AA0A6; --fg-4:#BFC4C9;
  --hover:#EDEEF0; --sel:#E9EBEE;
  --line:#E8E9EB; --box:#E4E6E9; --rail:#CBD0D6; --rail-hi:#8E969F;
  --fork:#65589A; --fork-bg:#F3F0F8; --fork-bd:#E4DEF0;
  --danger:#C4423A;
  --sans:'Inter',-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;
  --mono:'JetBrains Mono',ui-monospace,Consolas,monospace;
  --r:7px; --step:24px; --ACTW:36px;}
.dialog{position:relative;width:720px;background:var(--panel);
  border:1px solid var(--line);border-radius:12px;
  box-shadow:0 1px 2px rgba(16,24,40,.04),0 12px 32px -8px rgba(16,24,40,.16),0 32px 72px -16px rgba(16,24,40,.14);
  display:flex;flex-direction:column;overflow:visible;}
.dhead{padding:14px 16px 0;display:flex;align-items:flex-start;gap:10px}
.dhead .lock{flex:1;min-width:0}
.dhead h1{font-size:15px;line-height:21px;font-weight:600;color:var(--fg);letter-spacing:-.006em}
.dhead .path{display:flex;align-items:center;gap:5px;margin-top:2px;font-size:12px;line-height:17px;color:var(--fg-3);overflow:hidden;white-space:nowrap}
.dhead .x{width:26px;height:26px;border-radius:6px;border:none;background:transparent;color:var(--fg-3);cursor:pointer;display:grid;place-items:center;flex:none}
.dhead .x:hover{background:var(--hover);color:var(--fg-2)}
.dtabs{display:flex;background:#F2F3F5;border-radius:7px;padding:2px;margin:12px 16px 0}
.dtabs button{flex:1;height:25px;border:none;background:transparent;border-radius:5px;font-family:var(--sans);font-size:12.5px;color:var(--fg-2);cursor:pointer;display:flex;align-items:center;justify-content:center;gap:5px}
.dtabs button.on{background:#fff;color:var(--fg);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.06)}
.dtabs .n{color:var(--fg-3);font-size:11.5px;font-variant-numeric:tabular-nums}
.dtools{display:flex;align-items:center;gap:4px;padding:9px 16px 4px}
.dtools .search{flex:1;display:flex;align-items:center;gap:6px;height:28px;padding:0 9px;border:1px solid var(--line);border-radius:6px;color:var(--fg-3);background:#FCFCFD}
.dtools .search span{font-size:12.5px;color:var(--fg-4)}
.dtools .btn{position:relative;width:28px;height:28px;border-radius:6px;border:1px solid var(--line);background:#FCFCFD;display:grid;place-items:center;color:var(--fg-3);cursor:pointer}
/*
 * 筛选按钮的两个状态。
 *   .on   —— 过滤条件不是默认值（列表被筛过），按钮点亮，避免用户误以为「会话丢了」。
 *   .fdot —— 右上角小圆点，颜色用品牌色，靠形状+颜色双通道表达，不只靠颜色。
 */
.dtools .btn:hover{color:var(--fg-2);background:var(--hover)}
.dtools .btn.on{color:var(--fg);background:#fff;border-color:var(--rail-hi)}
.dtools .btn .fdot{position:absolute;top:3px;right:3px;width:5px;height:5px;border-radius:50%;background:#2F6FEB;border:1px solid #fff}
.tree{padding:6px 14px 8px;flex:1;min-height:0;max-height:500px;overflow-y:auto}
.tree::-webkit-scrollbar{width:8px}
.tree::-webkit-scrollbar-thumb{background:#D8DBDE;border-radius:4px}
.tree::-webkit-scrollbar-track{background:transparent}
/*
 * 行。
 *
 * 缩进用 padding-left（BranchRow 里按 indentOf(depth) 算，基础内边距 8px），
 * 行宽始终 100%，右侧 .left/.right 的可用空间逐行一致 ——
 * 血缘点 / 时间 / 轮数才能严格成列。
 *
 * 树的竖线与拐角由 .rail / .corner 两个绝对定位的 1px 元素画：
 * 它们上下各溢出 5px，正好跨过 4px 行距，与相邻行接上，
 * 所以「谁挂在哪条线下面」一眼就能看出来。
 */
.blk{position:relative;display:flex;align-items:center;gap:6px;
  box-sizing:border-box;
  max-width:100%;
  height:32px;padding:0 4px 0 8px;
  border:1px solid var(--box);border-radius:var(--r);background:#fff;
  margin-bottom:4px;
  font-size:13.5px;line-height:18px;
  transition:background .12s,border-color .12s}
/*
 * 悬停中的行要浮在兄弟行之上。
 *
 * 每行都是 position:relative（为了放导轨与拐角），所以行与行之间本来
 * 按 DOM 顺序叠放 —— 后面的行盖住前面的。这会导致「hover 上面一行时，
 * 它自己的悬停提示 / 浮层被下面那行挡掉」。
 *
 * 加一个 z-index 让当前交互的行永远在最上层。
 * （更彻底的修法是 tooltip 开 portal，见 BranchRow 里的说明；两者一起用最稳。）
 */
.blk:hover,.blk.sel{z-index:3}
/*
 * 树线：导轨（祖先列上的竖线）与拐角（本行的横臂 + 竖直段）。
 *
 * 旧实现用的是「渐变色块画竖线 + 伪元素拐角」，有两个毛病：
 *   1. 竖线是靠 repeating-linear-gradient 每 24px 铺一条，**不知道哪一支
 *      已经结束** —— 最后一个子节点下面也会继续画线；
 *   2. 拐角与竖线不在同一根轴上（拐角在 indent-12，竖线在 12+24k），
 *      于是看起来「线是断的、拐角是飘的」。
 *
 * 现在两者都改成真实的 1px 元素，位置由同一个栅格（indentOf）算出：
 *   第 d 层的列轴 x = indentOf(d) - 4（内容从 8 + indentOf(d) 开始，
 *   横臂正好 12px 接到内容；常数项之差与 STEP 无关，故恒为 12px）
 * 并且上下各溢出 5px —— 行高 32px、行距 4px，溢出后与相邻行重叠，
 * 竖线跨行连续。
 */
.blk .rail{position:absolute;top:-5px;bottom:-5px;width:1px;background:var(--rail);pointer-events:none;opacity:.85}
/*
 * 横臂长度 = 本行内容起点(8 + indentOf(depth)) - 树线列(treeColumnX(depth))
 *          = 8 + STEP - TREE_OFFSET = 8 + 24 - 12 = 20px
 * 与层级无关（常数项之差恒定）。改 TREE_OFFSET 或 STEP 必须同步此值。
 */
.blk .corner{position:absolute;top:50%;height:1px;width:20px;background:var(--rail);pointer-events:none;opacity:.85}
/* 向上的竖直段：从上方行距接到横臂（└ 的那一竖） */
.blk .corner::before{content:"";position:absolute;left:0;top:-21px;width:1px;height:21px;background:var(--rail)}
/* 非最后一个子节点：竖直段继续往下（└ 变 ├） */
.blk .corner.down::after{content:"";position:absolute;left:0;top:0;width:1px;height:21px;background:var(--rail)}
.blk:hover .rail,.blk:hover .corner,.blk:hover .corner::before,.blk:hover .corner::after{opacity:1}
.blk:hover{background:var(--hover);border-color:#D5D9DE}
.blk.sel{background:#F3F5F8;border-color:#BFC6CF;box-shadow:inset 3px 0 0 0 #9AA6B4}
.blk.root{font-weight:500}
/*
 * 「当前会话」行（主对话区正在显示的那一条）。
 *
 * 三种视觉信号叠在一起，保证一眼能找到，且不依赖颜色一种通道：
 *   1. 左侧 3px 强调竖条（inset box-shadow，不占布局、不影响缩进）
 *   2. 淡淡的品牌底色 + 描边加深
 *   3. 标题后的「当前」小徽标
 *
 * ⚠️ 用 box-shadow 画竖条而不是改 border-left：
 *     改 border 会让行内容整体右移 3px，和未选中行对不齐，缩进观感会错乱。
 *
 * ⚠️ 也不要在这里引入 opacity —— 会创建层叠上下文，把「更多操作」的
 *     tooltip 关进本行（这个坑在 .blk.archived 上已经踩过一次）。
 *
 * 与 .sel（用户在本弹框里点选的行）互不冲突：
 *   .sel 是操作焦点，.current 是「你现在在看哪个」。两者可同时为真。
 */
.blk.current{
  background:#F3F7FC;
  border-color:#B9CFE6;
  box-shadow:inset 3px 0 0 0 #2F6FEB;
}
.blk.current:hover{background:#EDF3FB;border-color:#A8C4E2}
.blk.current .title{color:#16324F}
/* 当前会话如果恰好也被点选，底色让位给选中态，但保留左侧竖条 */
.blk.current.sel{background:#EAF1FA;box-shadow:inset 3px 0 0 0 #2F6FEB,0 0 0 1px rgba(47,111,235,.14)}
.title .cur{margin-left:6px;font-family:var(--mono);font-size:9px;line-height:13px;
  padding:1px 5px;border-radius:3px;background:#E3EEFB;color:#2F6FEB;
  border:1px solid #C8DCF3;letter-spacing:-.02em;vertical-align:1px;white-space:nowrap}
/*
 * 归档行：用「降低对比度」表达弱化，不要用 opacity。
 *
 * 踩过的坑：之前写的是 opacity:.55。
 * opacity 小于 1 会创建**新的层叠上下文**，于是这一行内部的 z-index
 * 只在行内比较，行与行之间又退回 DOM 顺序 ——
 * hover 归档行时，它下面的未归档行照样盖上来，把「更多操作」的提示挡住。
 * 这正是用户截屏里那个现象，而且只在归档行复现。
 *
 * 改成只调文字与边框的颜色：视觉上一样是「淡」，但不产生层叠上下文。
 */
.blk.archived{background:#FCFCFD}
.blk.archived .title{color:#9AA0A6}
.blk.archived .meta{color:#BFC4C9}
/* 行本身不可点（不会切换对话），但行内的按钮要能点 —— 那是取消归档的入口，
   所以 not-allowed 只加在行的非按钮区域。 */
.blk.archived:hover{background:#F7F8F9}
.blk.archived .ib{cursor:pointer}
.blk .lv{flex:none;font-family:var(--mono);font-size:9px;line-height:13px;padding:1px 4px;border-radius:3px;background:#F0F1F3;color:var(--fg-3);border:1px solid #E6E8EA;letter-spacing:-.02em}
/*
 * 展开箭头。
 *
 * 宽度 13px → 9px，并吃掉自身右侧一半间距（margin-right:-3px 抵消 .blk 的 gap:6px）。
 * 原来「箭头 + gap」固定吃掉 19px/行，现在 12px —— 深树里每行能多留 7px 给标题。
 *
 * 为什么不用 .blk 的 gap 调：那个 gap 是行内所有元素共用的，
 * 改它会把「标题 → 右侧时间/轮数」的间距也一起缩小，属于误伤。
 *
 * ## 点击热区（视觉尺寸不变，可点范围放大）
 *
 * 9px 的图标太小、不好点，但不能直接把它撑大 —— 那会把刚省下来的宽度又吃回去。
 * 所以用 before 伪元素向外扩一圈透明热区：
 *   - inset:-6px -5px → 实际可点范围约 19×28px（图标本身 9×16）；
 *   - 上下各溢出 6px，覆盖行高 32px 的大部分，接近整行高度；
 *   - pointer-events:auto 让伪元素也能接住点击（它继承父元素的 cursor 与 onClick）；
 *   - position:relative 挂在 .chev 上，伪元素才能相对它定位。
 *
 * 伪元素是绝对定位的，不参与 flex 布局，所以对行宽零影响 ——
 * 这正是「不改大小、只扩大选中范围」的做法。
 */
.chev{width:9px;height:16px;margin-right:-3px;position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--fg-3);cursor:pointer;transition:transform .15s}
/*
 * 热区扩展层。
 *
 * 只用 ::before 一层（不是两层），因为箭头本体只有 9×16，
 * 单层向外 6/5px 已足够覆盖常见点击误差；再大就会盖到相邻的 L 徽标或标题，
 * 反而容易误触。
 */
.chev::before{content:"";position:absolute;inset:-6px -5px;pointer-events:auto}
.chev.open{transform:rotate(90deg)}
.cap{flex:none;display:inline-flex;align-items:center;font-family:var(--mono);font-size:9px;line-height:13px;letter-spacing:-.02em;padding:1px 5px;border-radius:3px;background:var(--fork-bg);color:var(--fork);border:1px solid var(--fork-bd);white-space:nowrap}
.title{flex:1;min-width:0;font-size:13.5px;line-height:18px;color:var(--fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/*
 * 就地重命名。
 *
 * 输入框直接长在标题的位置上：行高不变、不额外弹窗，
 * 用户改完按 Enter 就好。.editing 允许溢出，否则 24px 高的输入框会被裁掉一半。
 * （注意：这个 CSS 模板字符串里**绝对不能出现反引号**，
 *   否则会提前闭合字符串，整段变成 变量.editing 被当成函数调用 ——
 *   运行时抛 ".editing is not a function"，整个 client 半边加载失败，
 *   表现就是「入口不见了」，而 node --check 完全查不出来。）
 */
.title.editing{display:flex;align-items:center;gap:6px;overflow:visible;white-space:normal}
.ren{flex:1;min-width:0;height:24px;box-sizing:border-box;padding:0 7px;
  border:1px solid var(--rail-hi);border-radius:5px;background:#fff;
  font-family:inherit;font-size:13px;line-height:22px;color:var(--fg);outline:none;
  box-shadow:0 0 0 3px rgba(101,88,154,.13)}
.ren.bad{border-color:var(--danger);box-shadow:0 0 0 3px rgba(196,66,58,.13)}
.ren:disabled{opacity:.6}
.renhint{flex:none;font-size:10.5px;line-height:14px;color:var(--fg-4);white-space:nowrap;max-width:220px;overflow:hidden;text-overflow:ellipsis}
.renhint.bad{color:var(--danger)}
.title .sfx{color:var(--fg-3)}
.title .arc{margin-left:6px;font-family:var(--mono);font-size:9px;line-height:13px;padding:1px 4px;border-radius:3px;background:#F0F1F3;color:#9AA0A6;border:1px solid #E6E8EA;vertical-align:1px}
/*
 * 右侧信息区（血缘点 / 创建 / 更新 / 轮数 / 操作按钮）。
 *
 * 允许收缩（min-width:0 + 内层可省略），否则一行太窄时，它作为
 * flex:none 的固定块会把左侧标题挤出容器，或者自己被容器边缘裁掉。
 */
.right{display:flex;align-items:center;gap:8px;flex:0 1 auto;min-width:0}
/*
 * 侧栏 workspace 行尾的「分支管理」入口按钮。
 *
 * 这个按钮是 DOM 补进去的（不是 React 渲染的），类名会借用旁边官方按钮的
 * CSS Modules 类名。但**借用可能失败**：官方若改了动作区的结构，或者这一行
 * 暂时没有兄弟按钮，就只剩 dsb-btn 一个类 —— 那时按钮会退回浏览器默认外观，
 * 也就是一圈明显的灰色边框（用户截图里那个「外边有框」）。
 *
 * 所以这里必须自带一套完整兜底：无边框、透明底、继承颜色、固定尺寸。
 * 有了这套，即使一个官方类都没借到，视觉也是对的。
 */
.dsb-btn{
  appearance:none;-webkit-appearance:none;
  border:0;background:transparent;box-shadow:none;
  padding:0;margin:0;
  width:20px;height:20px;
  display:inline-flex;align-items:center;justify-content:center;
  border-radius:4px;
  color:inherit;cursor:pointer;flex:none;
  font:inherit;
}
.dsb-btn:hover{background:var(--hover)}
.dsb-btn:active{background:var(--rail)}
.dsb-btn svg{display:block}
/* 列间距 5px：8px 时三列之间会明显发散，5px 才有「一组信息」的紧凑感 */
.meta{display:flex;align-items:center;gap:5px;font-size:11.5px;line-height:16px;color:var(--fg-3);font-variant-numeric:tabular-nums;min-width:0;overflow:hidden}
/*
 * meta 里的各段：整段尽量不换行；空间不够时**整段整体让位**（flex:none + 由
 * 外层 .meta 的 overflow:hidden 裁掉尾巴），而不是把段内文字压成两行。
 * 这里保持 flex:none 是刻意的：让文字扛住不折行，比压缩宽度更好看。
 */
.meta .it{display:inline-flex;align-items:center;gap:4px;white-space:nowrap;flex:none}
/*
 * 「轮」列定宽右对齐。
 *
 * 轮数位数会变（8 / 111 / 5828），若不定宽，每一行的「N 轮」整体宽度不同，
 * 前面那几列（创建 / 更新）就会被推得左右错开 —— 看起来像没对齐。
 * 给定 min-width + 右对齐，数字变了也不影响其它列的位置。
 */
/* 「轮」列定宽右对齐；40px 够放三位数（112 轮 ≈ 36px），四位数会自然撑开一点 */
.meta .it.turns{min-width:40px;justify-content:flex-end;font-variant-numeric:tabular-nums}
/*
 * 时间两列也定宽。
 *
 * 去掉「创建 / 更新」标签后，右侧信息区是**右对齐**的：整块贴着行尾，
 * 列宽一变，列里的分隔竖线就会逐行错开（用户截图里那个现象）。
 * 所以日期与相对时间各自占固定宽度、内容右对齐。
 *
 * 宽度只取「刚好装下最长内容」+1~2px：
 * 右对齐时多出来的宽度全堆在**文字左边**，列一宽就成了肉眼可见的空隙
 * （上一版给了 40/52，结果每行都像在时间前面空了一大块）。
 * 现在的实测宽度：日期 11-23 约 33px；相对时间 10 分钟 / 15 小时 约 38px。
 *
 * （注意：这个 CSS 模板字符串里绝对不能出现反引号，否则会提前闭合字符串，
 *   整段变成「把某个单词当函数调用」，运行时直接抛错、整个客户端半边加载失败。）
 */
.meta .it.date{width:34px;justify-content:flex-end}
.meta .it.rel{width:41px;justify-content:flex-end;white-space:nowrap}
.meta .k{color:var(--fg-4);font-size:11px}
.meta .v{color:var(--fg-2)}
.meta .mono{font-family:var(--mono);font-size:11px}
/* 分隔竖线：原来用 --line（#E8E9EB）太淡，去掉「创建/更新」标签后就靠它分段，加深一档 */
.meta .sep{width:1px;height:11px;background:var(--rail);flex:none}
.meta .dot{width:6px;height:6px;border-radius:50%;flex:none}
.dot.ok{background:#8FA88B}
.dot.infer{background:#C6B08A}
.acts{display:flex;align-items:center;gap:2px;width:var(--ACTW);justify-content:flex-end;flex:none}
.ib{width:15px;height:15px;border-radius:4px;border:none;background:transparent;color:var(--fg-3);cursor:pointer;display:grid;place-items:center;padding:0;flex:none;opacity:0;transition:opacity .12s,color .12s,background .12s}
.blk:hover .ib{opacity:1}
.ib:hover{color:var(--fg);background:#DDE0E4}
.ib.on{opacity:1;background:#DDE0E4;color:var(--fg)}
.ib.del:hover{color:var(--danger);background:#FBE9E7}
.fold{display:flex;align-items:center;gap:6px;height:28px;margin-bottom:4px;padding:0 8px;border:1px dashed #DCDFE3;border-radius:var(--r);background:#FBFBFC;font-size:11.5px;color:var(--fg-3);cursor:pointer}
.fold:hover{background:#F2F3F5;color:var(--fg-2);border-color:#CDD2D7}
.fold .more{margin-left:auto;color:var(--fg-2);font-size:11px}
/*
 * 行内「⋯」菜单。
 *
 * 定位：position:fixed + 点击时快照的视口坐标（见 RowMenu）。
 * 之所以能在弹框里正确地以**视口**为参照，是因为遮罩 .dsb-sheet 已经去掉了
 * backdrop-filter（见其注释）—— 没有任何祖先再创建包含块，fixed 就是视口级。
 *
 * 层级：z-index 给足。虽然菜单现在与弹框内容不再共享同一个层叠上下文，
 * 但保险起见仍要高于内容，避免浏览器把 fixed 元素画在内容之下。
 */
.menu{position:fixed;z-index:2000;
  width:196px;padding:4px;
  background:#fff;border:1px solid #E3E5E8;border-radius:10px;
  box-shadow:0 2px 4px rgba(16,24,40,.04),0 12px 32px -8px rgba(16,24,40,.18);
  }

.menu .mi{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;
  border:none;background:transparent;border-radius:6px;
  font-family:var(--sans);font-size:12.5px;color:var(--fg);cursor:pointer;text-align:left}
.menu .mi:hover{background:var(--hover)}
.menu .mi .ic{width:14px;height:14px;flex:none;color:var(--fg-2);display:grid;place-items:center}
.menu .mi .lb{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.menu .mi .kb{font-family:var(--sans);font-size:10.5px;color:var(--fg-4);flex:none;letter-spacing:0;white-space:nowrap}
.menu .mi.danger{color:var(--danger)}
.menu .mi.danger:hover{background:#FDF1F0}
.menu .sp{height:1px;background:var(--line);margin:4px 6px}
/* 筛选菜单：比行内菜单宽一点（选项文案较长，不能被省略号吃掉） */
.menu.filter{width:238px}
.menu .mi.on{background:var(--hover)}
/* 勾选列固定宽度，保证三项的文字左边整齐对齐 */
.menu .mi .ck{width:12px;height:12px;flex:none;display:grid;place-items:center;color:#2F6FEB}
.dfoot{border-top:1px solid var(--line);padding:9px 16px;display:flex;align-items:center;gap:8px;background:var(--bg-2);border-radius:0 0 12px 12px}
.fhint{font-size:10.5px;line-height:15px;color:var(--fg-3);flex:1;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.fhint .lg{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.fhint .lg i{width:6px;height:6px;flex:none;border-radius:50%;display:inline-block;box-sizing:border-box}
.fhint .lg i.a{background:#8FA88B}
.fhint .lg i.b{background:#C6B08A}

/* 底部按钮区 + 搜索框内输入 + 折叠提示行（设计稿 .fbtns / .b / .dtools .search input / .fold .more） */
.fbtns{display:flex;align-items:center;gap:6px;flex:none}
.b{height:26px;padding:0 10px;border:1px solid var(--line);border-radius:6px;background:#fff;
  font-family:var(--sans);font-size:12px;color:var(--fg-2);cursor:pointer;display:inline-flex;align-items:center;gap:4px}
.b:hover{background:var(--hover);border-color:#D5D9DE}
.b.pri{background:#1F2328;border-color:#1F2328;color:#fff;font-weight:500}
.b.pri:hover{background:#2C333A;border-color:#2C333A}
.dtools .search{gap:6px;cursor:text}
.dtools .search svg{flex:none;color:var(--fg-4)}
.dtools .search input{flex:1;min-width:0;border:none;background:transparent;outline:none;
  font-family:var(--sans);font-size:12.5px;color:var(--fg)}
.dtools .search input::placeholder{color:var(--fg-4)}
.fold .chev{color:var(--fg-4)}
.tree .empty,.tree .loading{padding:34px 12px;text-align:center;font-size:12.5px;color:var(--fg-3);line-height:20px}

/* ── 弹框外框（设计稿 .mask + 居中容器）── */
/*
 * 弹框遮罩。
 *
 * 这里刻意不用 backdrop-filter。
 *
 * backdrop-filter 不仅做视觉模糊，它还会：
 *   1. 创建包含块（containing block）—— 后代里所有 position:fixed
 *      不再以视口为参照，而是以本元素为参照；
 *   2. 创建新的层叠上下文 —— 后代的 z-index 只在内部比较，
 *      再大也压不过这个上下文之外的元素。
 *
 * 本弹框里的行内「⋯」菜单正是 position:fixed 的，于是它的坐标参照系
 * 被换掉、层叠顺序被关进遮罩层，表现为「菜单出现在按钮旁边但右半边被盖住/裁掉」。
 *
 * 结论：遮罩只用半透明底色，不加模糊。少一层视觉糖，换菜单定位与层级可靠。
 * 需要恢复模糊的话，必须同时接受菜单只能留在遮罩内这一限制（或者给
 * 菜单单独做 portal —— 但 client module 没有 react-dom，做不到）。
 */
.dsb-sheet{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:rgba(31,35,40,.32);-webkit-user-select:none;user-select:none}
.dsb-panel{position:relative;width:720px;max-width:min(720px,92vw);max-height:86vh;background:var(--panel);border:1px solid var(--line);border-radius:12px;
  box-shadow:0 1px 2px rgba(16,24,40,.04),0 12px 32px -8px rgba(16,24,40,.16),0 32px 72px -16px rgba(16,24,40,.14);
  display:flex;flex-direction:column;overflow:visible}
/* 行内文字一律不可选中：点击只该是选中行，不是拖选文本 */
.dsb-panel,.dsb-panel *{-webkit-user-select:none;user-select:none}
.dsb-panel input{-webkit-user-select:text;user-select:text}
/* 菜单项里的图标/快捷键灰阶 */
.menu .mi .ic svg{display:block}
/*
 * 右缘拖拽手柄。
 *
 * 为什么需要：标题长了会被省略号截断，而 720px 是写死的宽度。
 * 加一个可拖动的右边缘，让用户自己把弹框拉宽。
 *
 * 关键约束：**拉宽只加给标题区**。
 * 行布局里 .title 是 flex:1、.right（时间/轮数/操作）是 flex:0 1 auto，
 * 所以面板变宽时多出来的空间全部落在 .title 上，右侧列位置不动 ——
 * 不需要额外写任何规则，靠现有的 flex 分配就成立。
 *
 * 手柄在右边缘外侧 3px、宽 8px，平时完全透明不破坏外观，
 * hover 时给一点提示色，方便发现它可以拖。
 */
.dsb-resize{position:absolute;top:0;right:-3px;bottom:0;width:8px;cursor:ew-resize;z-index:5;
  background:transparent;border-radius:0 12px 12px 0;transition:background .12s}
.dsb-resize:hover,.dsb-resize.on{background:rgba(47,111,235,.18)}
/* 拖动时禁止选中文本，并统一光标 */
.dsb-resizing,.dsb-resizing *{cursor:ew-resize!important;-webkit-user-select:none!important;user-select:none!important}
`;

		/** 注入样式（幂等）。 */
		function ensureStyle() {
			if (document.getElementById(STYLE_ID) !== null) return;
			const style = document.createElement("style");
			style.id = STYLE_ID;
			style.textContent = CSS;
			document.head.appendChild(style);
		}

		// ───────────────────────────── 工具
		/**
		 * 相对时间文本。
		 *
		 * 优先用官方 `relativeTime`（跟随界面语言，和侧栏会话行的「3分钟前」完全一致）；
		 * 拿不到才用本地实现兜底。
		 *
		 * @param {number} timestamp - 毫秒时间戳。
		 * @returns {string} 「3分钟前」这类短文本。
		 */
		function relativeTime(timestamp) {
			if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
			if (officialRelativeTime !== undefined) {
				try {
					const text = officialRelativeTime(timestamp);
					if (typeof text === "string" && text !== "") return text;
				} catch {
					// 官方实现失败就用本地兜底
				}
			}
			const delta = Date.now() - timestamp;
			const minute = 60_000;
			const hour = 60 * minute;
			const day = 24 * hour;
			if (delta < minute) return "刚刚";
			if (delta < hour) return `${Math.floor(delta / minute)}分钟前`;
			if (delta < day) return `${Math.floor(delta / hour)}小时前`;
			if (delta < 30 * day) return `${Math.floor(delta / day)}天`;
			if (delta < 365 * day) return `${Math.floor(delta / (30 * day))}个月前`;
			return `${Math.floor(delta / (365 * day))}年前`;
		}

		/**
		 * 绝对时间（月-日 时:分）。
		 * @param {number} timestamp - 毫秒时间戳。
		 * @returns {string} 格式化文本。
		 */
		function absoluteTime(timestamp) {
			if (!Number.isFinite(timestamp) || timestamp <= 0) return "—";
			const date = new Date(timestamp);
			const pad = (value) => String(value).padStart(2, "0");
			return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
		}

		/**
		 * 只显示「月-日」的短日期（用于「创建」列）。
		 *
		 * 创建时间只是个参照点（判断分支谁先谁后），带上时分反而占宽度、
		 * 还会和右边的相对时间打架。悬停时用 title 给出完整时间。
		 *
		 * @param {number} timestamp - 毫秒时间戳。
		 * @returns {string} 形如 `11-29`；无值返回 `—`。
		 */
		function shortDate(timestamp) {
			if (!Number.isFinite(timestamp) || timestamp <= 0) return "—";
			const date = new Date(timestamp);
			const pad = (value) => String(value).padStart(2, "0");
			return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
		}

		/**
		 * 相对时间，口径与左侧栏完全一致：刚刚 / N 分钟 / N 小时 / N 天 / N 个月 / N 年。
		 *
		 * 为什么不用官方 `relativeTime`：它返回的是 `{ unit, n }`，单位还要经过
		 * locale 字典拼中文（官方侧栏就是这么拼的）。这里 UI 只有中文，
		 * 自己拼更直接，也避免依赖 primitives 的内部导出。
		 *
		 * @param {number} timestamp - 毫秒时间戳。
		 * @returns {string} 形如 `3 分钟`、`8 天`；无值返回 `—`。
		 */
		function relativeTime(timestamp) {
			if (!Number.isFinite(timestamp) || timestamp <= 0) return "—";
			const diff = Math.max(0, Date.now() - timestamp);
			const minute = 60 * 1000;
			if (diff < minute) return "刚刚";
			const minutes = Math.floor(diff / minute);
			if (minutes < 60) return `${minutes} 分钟`;
			const hours = Math.floor(minutes / 60);
			if (hours < 24) return `${hours} 小时`;
			const days = Math.floor(hours / 24);
			if (days < 30) return `${days} 天`;
			const months = Math.floor(days / 30);
			if (months < 12) return `${months} 个月`;
			return `${Math.floor(months / 12)} 年`;
		}

		/**
		 * 从标题里拆出 DSH 自动加的后缀（如 `(1)`），让标题主体与后缀分开上色。
		 * @param {string} title - 完整标题。
		 * @returns {{ base: string, suffix: string }} 拆分结果。
		 */
		function splitSuffix(title) {
			const match = /^(.*?)(\s*\(\d+\))$/.exec(title ?? "");
			if (match === null) return { base: title ?? "", suffix: "" };
			return { base: match[1], suffix: match[2] };
		}

		/**
		 * 把扁平列表整理成「根 + 子」的渲染顺序。
		 *
		 * 宿主已给出 parentId，这里只做两件事：
		 *   1. 只保留某一族（同一个根）的成员；
		 *   2. 按创建时间排序，保证父在子之前。
		 *
		 * @param {object[]} sessions - 宿主返回的会话。
		 * @param {string} rootId - 根会话 id。
		 * @returns {object[]} 按深度优先展开的渲染项。
		 */
		function buildRows(sessions, rootId) {
			const byId = new Map(sessions.map((session) => [session.sessionId, session]));
			const children = new Map();
			for (const session of sessions) {
				if (session.parentId === null) continue;
				if (!children.has(session.parentId)) children.set(session.parentId, []);
				children.get(session.parentId).push(session);
			}
			for (const list of children.values()) {
				list.sort((left, right) => left.createdAt - right.createdAt);
			}

			const rows = [];
			const seen = new Set();
			/** 显式栈，防递归爆栈（实测族内最长 15 层，但上限不设死）。 */
			const stack = [{ id: rootId, depth: 0 }];
			while (stack.length > 0) {
				const { id, depth } = stack.pop();
				if (seen.has(id)) continue;
				seen.add(id);
				const session = byId.get(id);
				if (session === undefined) continue;
				rows.push({ session, depth });
				// 逆序入栈，保证先序遍历时兄弟按时间正序
				const kids = children.get(id) ?? [];
				for (let index = kids.length - 1; index >= 0; index -= 1) {
					stack.push({ id: kids[index].sessionId, depth: depth + 1 });
				}
			}
			return rows;
		}

		/**
		 * 从 slot props 里取出会话列表。
		 *
		 * 官方把 store 类东西以 **hook** 形式注入 slot props（如 `useSessions`），
		 * 而不是原始数组。这些 hook 只能在组件渲染期调用，所以本函数必须在
		 * 组件体内执行。
		 *
		 * 依次尝试：
		 *   1. `props.sessions` —— 已经是数组（某些 slot 直接给值）
		 *   2. `props.useSessions(selector)` —— 官方 hook
		 *   3. `props.useSessionList(selector)` —— 旧命名
		 *
		 * @param {object} props - slot 注入的 props。
		 * @returns {object[]} 会话数组；都拿不到时为空数组。
		 */
		/** @deprecated 保留但不再调用：shell.overlay 的 props 里没有会话数据，改用 SessionFeedBridge。 */
		function pickSessionsFromProps(props) {
			// 诊断：把 shell.overlay 实际给了什么说清楚，避免「0 个会话」无从下手
			try {
				const keys = props !== null && typeof props === "object" ? Object.keys(props) : [];
				const shapes = keys.map((k) => `${k}:${typeof props[k]}`).join(" ");
				logDebug(`[${PLUGIN_ID}] shell.overlay props → ${shapes || "(空)"}`);
			} catch {
				// 诊断失败不影响主流程
			}

			if (props === null || typeof props !== "object") return [];
			if (Array.isArray(props.sessions)) return props.sessions;
			for (const key of ["useSessions", "useSessionList", "useSessionSummaries"]) {
				const hook = props[key];
				if (typeof hook !== "function") continue;
				try {
					const value = hook((state) => state);
					if (Array.isArray(value)) return value;
					if (value !== null && typeof value === "object") {
						if (Array.isArray(value.items)) return value.items;
						if (Array.isArray(value.sessions)) return value.sessions;
					}
				} catch (error) {
					console.warn(`[${PLUGIN_ID}] 读取会话快照失败（${key}）`, error);
				}
			}
			return [];
		}

		/**
		 * 归一路径用于比较：统一分隔符、去尾部斜杠、转小写。
		 * Windows 上 `D:\a\b` 与 `D:/a/b/` 是同一个目录。
		 * @param {string} value - 原始路径。
		 * @returns {string} 归一后的路径。
		 */
		function normalizePath(value) {
			return String(value).replace(/[\\\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
		}

		/**
		 * 把官方的会话快照映射成树需要的形状。
		 *
		 * 只做纯映射，不推断血缘：
		 *   - `parentId` 由 `resolveParent` 按优先级给出：
		 *     日志头血缘（宿主 `/turns` 的 parents 表）> 官方 `parentId` >
		 *     本地 fork 记录
		 *   - `seedEnd` / `forkTurn` 在没有宿主服务时拿不到，这里不假装有
		 *   - 拿不到父指针的 fork 会以根节点出现，用 `lineageSource: null` 标出来
		 *
		 * @param {object[] | undefined} list - 官方 SessionSummary 数组。
		 * @param {string | undefined} cwd - 当前工作区路径（用于过滤）。
		 * @returns {object[]} 树节点数组。
		 */
		/**
		 * 归一路径用于比较：统一分隔符、去尾部斜杠、转小写。
		 * Windows 上 `D:\a\b` 与 `D:/a/b/` 是同一个目录。
		 * @param {string} value - 原始路径。
		 * @returns {string} 归一后的路径。
		 */
		function normalizePath(value) {
			return String(value).replace(/[\\\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
		}

		/**
		 * 从官方 SessionSummary 里取「轮数」。
		 *
		 * 官方快照的字段（实测，2026-11 的 desktop 版）：
		 *   id, displayTitle, running, retainedBy, blank, updatedAt,
		 *   formatStatus, projectionValues, title, cwd
		 *
		 * **没有** turnCount / turns 这种直给字段。轮数是投影值：
		 *   projectionValues.sessionStats.val.turns
		 *
		 * 同一个会话的投影快照里，`rows.sessionStats.val.turns` 就是它
		 * （`.dsh/storages/session_projcache.json` 可直接看到）。
		 *
		 * 这里按优先级逐个退让，兼容不同版本与形态；都取不到才返回 0。
		 *
		 * @param {object} item - 官方 SessionSummary。
		 * @returns {number} 轮数（非负整数）。
		 */
		function pickTurns(item) {
			if (item === null || typeof item !== "object") return 0;
			const candidates = [
				// ① 当前版本的权威位置
				item.projectionValues?.sessionStats?.val?.turns,
				// ② 少数封装可能拍平一层
				item.projectionValues?.sessionStats?.turns,
				item.projectionValues?.turns,
				// ③ 兜底：老字段
				item.turnCount,
				item.turns,
			];
			for (const value of candidates) {
				if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
			}
			// ④ sessionStats 可能是懒加载的：拿不到就 0，不猜
			return 0;
		}

		/**
		 * 把一个会话 id 对齐到参照 id 的书写形态。
		 *
		 * 日志头里 `parentSession` 写作 `session-<uuid>`，而部分会话 id
		 * 是裸 `<uuid>`（磁盘目录两种形态都存在）。树的父子分组靠
		 * **字符串相等**匹配，父指针必须与父节点的 sessionId 同形才能挂上。
		 *
		 * @param {string} id - 待对齐的 id。
		 * @param {string} ref - 参照 id（取它是否带 `session-` 前缀）。
		 * @returns {string} 对齐后的 id。
		 */
		function alignIdFormat(id, ref) {
			if (typeof id !== "string" || typeof ref !== "string") return id;
			const bare = id.replace(/^session-/, "");
			return ref.startsWith("session-") ? `session-${bare}` : bare;
		}

		/**
		 * 解析一条会话的父指针。
		 *
		 * 优先级：**血缘文件（唯一入口）** > 官方字段 > 历史 localStorage 记录。
		 *
		 *   1. **血缘文件**（lineage.json，GET /lineage 下发）：文件是唯一
		 *      入口，命中即用；source "log"/"seed"/"manual" 分别标注来源。
		 *   2. **官方字段**：快照里的 `parentId`（懒加载投影，约一半会话带；
		 *      仅作文件缺条时的兜底）。
		 *   3. **本地 fork 血缘**（`dsh.session-branch.lineage.v1`，0.2 前版本
		 *      写入的历史记录；现版本 fork 改写血缘文件，此键不再新增）。
		 *
		 * @param {string} sessionId - 会话 id。
		 * @param {object} item - 官方 SessionSummary。
		 * @param {Record<string, {parentId?: string}>} lineage - 历史 localStorage 血缘表。
		 * @returns {{ parentId: string | null, source: "log" | "seed" | "manual" | "official" | "recorded" | null }} 父指针及其来源。
		 */
		function resolveParent(sessionId, item, lineage) {
			const normalized = sessionId.replace(/^session-/, "");
			const fileEntry = lineageFile.get(normalized);
			if (fileEntry !== undefined) {
				const aligned = alignIdFormat(fileEntry.parentId, sessionId);
				if (aligned !== sessionId) return { parentId: aligned, source: fileEntry.source };
			}
			const officialParent =
				typeof item.parentId === "string"
					? item.parentId
					: typeof item.parentSessionId === "string"
						? item.parentSessionId
						: null;
			const recorded = lineage[normalized] ?? lineage[sessionId];
			if (officialParent !== null && officialParent !== sessionId) {
				return { parentId: officialParent, source: "official" };
			}
			if (typeof recorded?.parentId === "string") {
				return { parentId: recorded.parentId, source: "recorded" };
			}
			return { parentId: null, source: null };
		}

		/** 上次打印过的「过滤掉 N 个空白会话」的 N，避免每次渲染刷屏。 */
		let blankSkippedLogged = -1;
		/** 最近一次归一化过滤掉的空白会话数（给弹框诊断日志用）。 */
		let lastBlankSkipped = 0;

		/**
		 * 把官方的会话快照映射成树需要的形状。
		 *
		 * 过滤规则（按优先级）：
		 *   1. 有 `workspaceSessionIds` 就用它——这是官方自己的归属关系，最准；
		 *   2. 没有就退回按 cwd 路径比较（做分隔符与大小写归一）；
		 *   3. 都没有就全收；
		 *   4. 空白会话不进树（见下面 blank 的说明）。
		 *
		 * @param {object[] | undefined} list - 官方 SessionSummary 数组。
		 * @param {string | undefined} cwd - 当前工作区路径（备用过滤）。
		 * @param {Set<string> | undefined} workspaceSessionIds - 该工作区的会话 id 集合。
		 * @returns {object[]} 树节点数组。
		 */
		function normalizeSessions(list, cwd, workspaceSessionIds) {
			if (!Array.isArray(list)) return [];

			/*
			 * 血缘表只读一次。
			 *
			 * 之前是在 for 循环里逐条 `readLineage()` —— 每条都
			 * `JSON.parse(localStorage)`，106 条就是 106 次解析。
			 */
			const lineage = readLineage();

			/*
			 * 空白会话（官方 `blank: true`）不进树。
			 *
			 * 官方语义：`blank` = 这个会话**一次消息都没发过**（新建但没用的对话、
			 * 刚 fork 出来还没动的子会话）。实测 `session-c902210c…` 的日志里
			 * 只有 session / permission / sandbox / approval / end-seed / title，
			 * **一个 `turn/end` 都没有** —— 它在树里就是一行空壳。
			 *
			 * 但不能无条件丢：如果某条会话的父指针指向它，直接丢会让子会话
			 * 变孤儿、整棵树散成平铺（这个坑在归档行上已经踩过一次）。
			 * 所以先算出「被谁当作父」的集合，只丢**叶子**空白会话。
			 */
			const referencedAsParent = new Set();
			for (const item of list) {
				if (item === null || typeof item !== "object") continue;
				const id = item.sessionId ?? item.id;
				if (typeof id !== "string") continue;
				const { parentId } = resolveParent(id, item, lineage);
				if (parentId !== null) referencedAsParent.add(parentId);
			}

			const out = [];
			let skippedBlank = 0;
			for (const item of list) {
				if (item === null || typeof item !== "object") continue;
				const sessionId = item.sessionId ?? item.id;
				if (typeof sessionId !== "string") continue;

				// ① 官方归属关系
				if (workspaceSessionIds !== undefined && workspaceSessionIds.size > 0) {
					if (!workspaceSessionIds.has(sessionId)) continue;
				} else if (typeof cwd === "string" && typeof item.cwd === "string") {
					// ② 路径兜底：Windows 上大小写与分隔符都可能不一致，先归一
					if (normalizePath(item.cwd) !== normalizePath(cwd)) continue;
				}

				// ④ 空白会话：只要不是别人的父节点就整条丢掉
				if (item.blank === true && !referencedAsParent.has(sessionId)) {
					skippedBlank += 1;
					continue;
				}

				const { parentId, source } = resolveParent(sessionId, item, lineage);
				out.push({
					sessionId,
					title: typeof item.title === "string" ? item.title : "",
					createdAt: typeof item.createdAt === "number" ? item.createdAt : 0,
					lastUpdated:
						typeof item.updatedAt === "number"
							? item.updatedAt
							: typeof item.lastActivityAt === "number"
								? item.lastActivityAt
								: typeof item.createdAt === "number"
									? item.createdAt
									: 0,
					cwd: typeof item.cwd === "string" ? item.cwd : null,
					parentId,
					// 官方没有这两个字段：根节点本来就不该有，fork 节点在纯 client 模式下无从得知
					seedEnd: parentId === null ? -1 : 0,
					forkTurn: null,
					/*
					 * 轮数（turn 数）。
					 *
					 * ⚠️ 之前读的是 `item.turnCount` —— 这个字段在官方 SessionSummary 上
					 * **根本不存在**，所以每一行都显示「0 轮」。
					 *
					 * 真实位置在投影值里：
					 *   `item.projectionValues.sessionStats.val.turns`
					 *
					 * 依据：`.dsh/storages/session_projcache.json` 里每个会话的
					 * `rows.sessionStats.val.turns` 就是轮数（官方 sidepanel 也是从这里取）。
					 * 客户端 SessionSummary 把整包投影值放在 `projectionValues` 下，
					 * 官方自己读 `projectionValues.agentPreset` 就是同样的形状
					 * （见 ui-workspace client.js:1424）。
					 *
					 * 兼容：老版本可能直接把 `turns` 放在 projectionValues 顶层，
					 * 或者曾经有 turnCount，这里按优先级逐个退让，取不到才记 0。
					 */
					turns: pickTurns(item),
					lineageSource: parentId === null ? null : source,
				});
			}
			if (skippedBlank > 0 && blankSkippedLogged !== skippedBlank) {
				blankSkippedLogged = skippedBlank;
				logDebug(
					`[${PLUGIN_ID}] 已过滤 ${skippedBlank} 个空白会话（官方 blank=true，从没发过消息）`,
				);
			}
			lastBlankSkipped = skippedBlank;
			return out;
		}

		/**
		 * 会话快照中转站。
		 *
		 * `useSessions` 是官方以 hook 形式注入 `sidebar.workspaces` 的 props 的，
		 * 而弹框挂在 `shell.overlay`，那个 slot 的 props 里**没有任何会话数据**。
		 * 所以：桥接组件在 sidebar 里读，写进这个模块级容器；弹框再从这里读。
		 */
		let feedSessions = [];
		/** 工作区快照（workspaceId → path 用）。 */
		let feedWorkspaces = [];
		/** 已归档的会话 id 集合（来自 workspaces 快照的顶层数组）。 */
		let feedArchived = new Set();

		/**
		 * 「等这条会话出现后，弹框里把它选中并滚到眼前」的一次性请求。
		 *
		 * 为什么需要：fork 出来的新会话要等快照更新才出现在树里，
		 * 而弹框可能已经滚到别处、或它挂在被折叠的父节点下面 ——
		 * 用户点了「新建分支」却看不到新行，会以为没生效。
		 *
		 * 动作（`runtimeActions.fork`）在模块级写这个字段，
		 * 弹框组件在自己渲染时消费它，两者不直接耦合。
		 * @type {string | null}
		 */
		let pendingReveal = null;

		/** 登记一次「新分支出现后请聚焦并滚动过去」。 */
		function requestDialogReveal(sessionId) {
			if (typeof sessionId === "string" && sessionId !== "") pendingReveal = sessionId;
		}

		/**
		 * 发布归档集合。
		 * @param {string[]} ids - 已归档会话 id。
		 */
		function publishArchived(ids) {
			const next = new Set(ids);
			if (next.size === feedArchived.size && [...next].every((id) => feedArchived.has(id))) return;
			feedArchived = next;
			for (const listener of [...feedListeners]) {
				try {
					listener();
				} catch {
					// 单个订阅者出错不影响其他人
				}
			}
		}
		const feedListeners = new Set();
		/** 只打印一次快照诊断，避免刷屏。 */
		let bridgeLogged = false;

		/**
		 * 发布最新会话快照。
		 * @param {object[]} list - 官方 SessionSummary 数组。
		 */
		function publishFeed(list) {
			if (!Array.isArray(list)) return;
			// 引用相同就不通知，避免无谓重渲染
			if (list === feedSessions) return;
			feedSessions = list;
			for (const listener of [...feedListeners]) {
				try {
					listener();
				} catch {
					// 单个订阅者出错不影响其他人
				}
			}
		}

		/**
		 * 订阅会话快照（供弹框用）。
		 * @returns {object[]} 当前快照。
		 */
		function useFeedSessions() {
			const [, force] = React.useState(0);
			React.useEffect(() => {
				let alive = true;
				const listener = () => {
					if (alive) force((value) => value + 1);
				};
				feedListeners.add(listener);
				return () => {
					alive = false;
					feedListeners.delete(listener);
				};
			}, []);
			return feedSessions;
		}

		/**
		 * 订阅「归档集合变化」，返回一个递增版本号。
		 *
		 * 为什么需要这个：`feedArchived` 是模块级普通变量，React 不会因为它变化
		 * 而重渲染。把版本号塞进 `useMemo` 的依赖数组，就能让 `allSessions`
		 * 在归档/取消归档之后重算 —— 否则归档状态永远停留在首次快照，
		 * 表现为「点了取消归档没反应」。
		 *
		 * @returns {number} 每次归档集合变化时 +1。
		 */
		function useArchivedVersion() {
			const [version, bump] = React.useState(0);
			React.useEffect(() => {
				let alive = true;
				const listener = () => {
					if (alive) bump((value) => value + 1);
				};
				feedListeners.add(listener);
				return () => {
					alive = false;
					feedListeners.delete(listener);
				};
			}, []);
			return version;
		}

		/**
		 * 把 `useSessions` 的状态拍平成数组。
		 *
		 * 官方快照的形状（依据 dsh-workspace-organizer 的实测选择器）：
		 *
		 *     { ids: string[], byId: Record<string, SessionSummary>, ... }
		 *
		 * `byId` 是**对象**不是数组，`ids` 才是顺序。所以先按 ids 取，
		 * 保证顺序是宿主真实顺序；id 在 byId 里查不到就跳过。
		 *
		 * @param {any} state - `useSessions((s) => s)` 的返回值。
		 * @returns {object[] | null} 会话数组；形状不认识时返回 null。
		 */
		function flattenSessionState(state) {
			if (state === null || typeof state !== "object") return null;
			// 已经是数组：最省事
			if (Array.isArray(state)) return state;
			// 官方形状：{ ids, byId }
			if (Array.isArray(state.ids) && state.byId !== null && typeof state.byId === "object") {
				const out = [];
				for (const id of state.ids) {
					const item = state.byId[id];
					if (item !== null && typeof item === "object") out.push(item);
				}
				return out;
			}
			// 其它可能的包装
			if (Array.isArray(state.items)) return state.items;
			if (Array.isArray(state.sessions)) return state.sessions;
			if (state.byId !== null && typeof state.byId === "object") {
				return Object.values(state.byId).filter((item) => item !== null && typeof item === "object");
			}
			return null;
		}

		/**
		 * 挂在 `sidebar.footer.action` 的桥接组件。
		 *
		 * 这个 slot 是 `kind: "list"`，我们只是往列表里加一项，不会替换任何原有内容。
		 * 组件本身不显示任何东西（`display:none`），只负责在渲染期调用官方
		 * `useSessions`，并把快照推给中转站供弹框读取。
		 *
		 * 为什么需要这一层：`useSessions` 只作为 **hook** 出现在 sidebar 系 slot 的
		 * props 里，`shell.overlay`（弹框所在）的 props 完全是空的。
		 *
		 * @param {object} props - slot 注入的 props。
		 * @returns {object | null} 零尺寸占位节点，或 null。
		 */
		function SessionFeedBridge(props) {
			let list = null;
			// 工作区快照：拿 workspaceId → path，以及已归档集合
			const wsHook = props?.useWorkspaces;
			if (typeof wsHook === "function") {
				try {
					const wsState = wsHook((value) => value);
					const items = Array.isArray(wsState)
						? wsState
						: Array.isArray(wsState?.items)
							? wsState.items
							: null;
					if (items !== null) feedWorkspaces = items;
					// 归档集合在 workspaces 快照的顶层，不在 session 快照里
					// （官方形状：{ items, archivedSessionIds, pinnedSessionIds, ... }）
					if (Array.isArray(wsState?.archivedSessionIds)) {
						publishArchived(wsState.archivedSessionIds);
					}
				} catch {
					// 拿不到就退回「展示全部会话」
				}
			}

			const hook = props?.useSessions;
			if (typeof hook === "function") {
				try {
					// hook 必须在渲染期无条件调用，保持调用顺序稳定
					const state = hook((value) => value);
					list = flattenSessionState(state);
					if (list !== null && list.length > 0 && !bridgeLogged) {
						bridgeLogged = true;
						logDebug(`[${PLUGIN_ID}] 会话快照已接通：${list.length} 条`);
						const sample = list[0];
						logDebug(
							`[${PLUGIN_ID}] 首条字段：${Object.keys(sample).join(", ")}`,
						);
						// 父指针存不存在，直接统计出来——这是「树 vs 列表」的唯一判据
						let withParent = 0;
						for (const item of list) {
							if (typeof item?.parentId === "string" && item.parentId !== "" && item.parentId !== item.id) withParent += 1;
						}
						logDebug(
							`[${PLUGIN_ID}] 首条预览：id=${String(sample.sessionId ?? sample.id ?? "?").slice(0, 16)} ` +
								`title=${JSON.stringify(String(sample.title ?? "").slice(0, 20))} ` +
								`parent=${sample.parentId ?? sample.parentSessionId ?? "(无)"} cwd=${sample.cwd ?? "(无)"}`,
						);
						logDebug(
							`[${PLUGIN_ID}] 血缘统计：${list.length} 条中 ${withParent} 条带 parentId` +
								(withParent === 0 ? "（官方快照没给父指针 → 只能平铺显示）" : ""),
						);
						/*
						 * 轮数诊断。全 0 时最可能是「投影值没随列表下发」——
						 * 官方侧栏自己不用轮数，所以 UI 列表未必带 sessionStats。
						 * 这条日志能直接看出 projectionValues 里到底有什么。
						 */
						let withTurns = 0;
						for (const item of list) {
							if (pickTurns(item) > 0) withTurns += 1;
						}
						logDebug(
							`[${PLUGIN_ID}] 轮数统计：${list.length} 条中 ${withTurns} 条有 turns` +
								(withTurns === 0
									? `（projectionValues 键=${JSON.stringify(Object.keys(sample.projectionValues ?? {}))}）`
									: ""),
						);
					}
				} catch (error) {
					console.warn(`[${PLUGIN_ID}] 读取会话快照失败`, error);
					list = null;
				}
			}
			React.useEffect(() => {
				if (list !== null) publishFeed(list);
			}, [list]);
			if (list === null) return null;
			// 零尺寸占位：不参与布局，也不影响 footer 的其它按钮
			return h("span", { "data-dsb-feed": "", style: { display: "none" } });
		}

		// ───────────────────────────── 图标
		const Icon = {
			chevron: (props) =>
				h("svg", { width: 9, height: 9, viewBox: "0 0 10 10", fill: "none", stroke: "currentColor", strokeWidth: 1.5, ...props },
					h("path", { d: "M3.5 2l3 3-3 3" })),
			branch: (props) =>
				h("svg", { width: 12, height: 12, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.4, ...props },
					h("circle", { cx: 4.5, cy: 4, r: 1.7 }),
					h("circle", { cx: 4.5, cy: 12, r: 1.7 }),
					h("circle", { cx: 11.5, cy: 7, r: 1.7 }),
					h("path", { d: "M4.5 5.7v4.6M4.5 8.5h4.3a1.2 1.2 0 001.2-1.2" })),
			rename: (props) =>
				h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.4, ...props },
					h("path", { d: "M10.5 2.5l3 3L6 13H3v-3l7.5-7.5z" })),
			archive: (props) =>
				h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.4, ...props },
					h("rect", { x: 2, y: 3, width: 12, height: 3.4, rx: 1 }),
					h("path", { d: "M3.2 6.4V12a1 1 0 001 1h7.6a1 1 0 001-1V6.4M6.5 9h3" })),
			copy: (props) =>
				h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.4, ...props },
					h("rect", { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.2 }),
					h("path", { d: "M10.5 5.5V3.7a1.2 1.2 0 00-1.2-1.2H3.7a1.2 1.2 0 00-1.2 1.2v5.6a1.2 1.2 0 001.2 1.2H5.5" })),
			more: (props) =>
				h("svg", { width: 12, height: 12, viewBox: "0 0 16 16", fill: "currentColor", ...props },
					h("circle", { cx: 8, cy: 3.2, r: 1.15 }),
					h("circle", { cx: 8, cy: 8, r: 1.15 }),
					h("circle", { cx: 8, cy: 12.8, r: 1.15 })),
			trash: (props) =>
				h("svg", { width: 12, height: 12, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.4, ...props },
					h("path", { d: "M3 4.5h10M6 4.5V3.2a.7.7 0 01.7-.7h2.6a.7.7 0 01.7.7v1.3M4.4 4.5l.6 8a1 1 0 001 .9h4a1 1 0 001-.9l.6-8" })),
			search: (props) =>
				h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.4, ...props },
					h("circle", { cx: 7, cy: 7, r: 4.5 }),
					h("path", { d: "M10.5 10.5L14 14" })),
			plus: (props) =>
				h("svg", { width: 11, height: 11, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.7, ...props },
					h("path", { d: "M8 3v10M3 8h10" })),
			sort: (props) =>
				h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.3, ...props },
					h("path", { d: "M5 3v10M5 13l-2-2M5 13l2-2M11 13V3M11 3l-2 2M11 3l2 2" })),
			expand: (props) =>
				h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.3, ...props },
					h("path", { d: "M4 3l4 4 4-4M4 9l4 4 4-4" })),
			collapse: (props) =>
				h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.3, ...props },
					h("path", { d: "M4 6l4-3 4 3M4 10l4 3 4-3" })),
			close: (props) =>
				h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, ...props },
					h("path", { d: "M4 4l8 8M12 4l-8 8" })),
			folder: (props) =>
				h("svg", { width: 12, height: 12, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.3, ...props },
					h("path", { d: "M2 5.5A1.5 1.5 0 013.5 4h3l1.5 1.5h4.5A1.5 1.5 0 0114 7v5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 12V5.5z" })),
			/*
			 * 筛选（滑块）图标 —— 与官方侧栏「筛选会话」那个按钮同款语义。
			 * 三条横线 + 两个滑块，比漏斗更贴近「多选筛选项」而不是「过滤条件」。
			 */
			filter: (props) =>
				h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.35, ...props },
					h("path", { d: "M2 4.5h12M2 8h12M2 11.5h12" }),
					h("circle", { cx: 6, cy: 4.5, r: 1.5, fill: "var(--panel, #fff)" }),
					h("circle", { cx: 10.5, cy: 11.5, r: 1.5, fill: "var(--panel, #fff)" })),
			check: (props) =>
				h("svg", { width: 12, height: 12, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.8, ...props },
					h("path", { d: "M3 8.5l3.2 3.2L13 4.6" })),
		};

		// ───────────────────────────── 行内的 fork 菜单
		/**
		 * 单行右侧的「更多」菜单。
		 *
		 * 优先用官方 `Menu`：它自带 portal（`portal: true`），菜单挂到 body 上，
		 * 不会被 `.tree` 的 `overflow-y:auto` 裁剪；边界翻转、键盘走位、
		 * 点外部关闭也全由它处理。
		 *
		 * 取不到官方组件时才退回自绘（保持功能不丢）。
		 *
		 * @param {{ anchor: DOMRect, actions: object, onClose: () => void, session: object }} props - 属性。
		 * @returns {object | null} React 元素。
		 */
		function RowMenu({ anchor, actions, onClose, session }) {
			/*
			 * ⚠️ hook 必须无条件、且在任何 return 之前调用 —— 这是 React 的硬规则。
			 * 下面这个 useMemo 原本写在 `if (Menu !== undefined)` 分支里，
			 * 与后面自绘退路里的 hooks 数量不一致，属于隐性违规。
			 *
			 * ⚠️ getAnchorRect 还必须**稳定引用**：
			 * 官方 Menu 的定位 effect 依赖它
			 *   `}, [open, portal, align, side, getAnchorRect, minWidthFromAnchor]);`
			 * 内联箭头每次都换新引用 → effect 每帧重跑 → 每帧 setFixedPos
			 * → 触发重渲染 → 再换新引用……`fixedPos` 在循环里被反复重置，
			 * 而首帧 lw/lh 还是 0（MEASURE_STYLE 隐藏测量），x/y 就会落到底边/左缘。
			 * 现象：菜单不贴「…」按钮，而是飘到弹框左下角。
			 */
			const getAnchorRect = React.useMemo(() => () => anchor, [anchor]);

			/*
			 * 这里**刻意优先自绘**，官方 Menu 只作为可选。
			 *
			 * 原因（实测，不是猜测）：官方 `Menu` 在 `portal` 模式下靠
			 * `getAnchorRect()` 取矩形再 `setFixedPos`，但它的定位 effect 依赖
			 * `getAnchorRect` 这个**函数引用**；同时首帧列表处于 MEASURE_STYLE
			 * （`visibility:hidden; left:0; top:0`）用来测宽高，此时
			 * `listEl.offsetWidth/offsetHeight` 为 0，`x/y` 就退化成视口左缘/底缘的钳制值。
			 * 在弹框（自身也是 portal + role=dialog 的模态层）里，这套测量窗口
			 * 更容易被抢在首帧之前，结果就是菜单稳定地飘到弹框左下角。
			 *
			 * 自绘版本没有这些不确定性：一次 `getBoundingClientRect` 快照
			 * → `position:fixed` 直接落在按钮下方，越界翻转是纯算术。
			 * 视觉上两者都走同一套设计 token，用户看不出差别。
			 *
			 * 需要切回官方菜单时把下面这行改成 `true` 即可（保留两条路径便于对照）。
			 */
			const preferNativeMenu = false;
			if (preferNativeMenu && Menu !== undefined) {
				// 注意：items 里的 onSelect 不设，只靠 Menu 的 onSelect 统一分发，
				// 否则同一个动作会被触发两次（官方 Menu 既会调 item.onSelect
				// 也会调 props.onSelect）。
				const items = [
					{ id: "rename", label: "重命名", icon: h(Icon.rename) },
					{ id: "fork", label: "分叉会话", icon: h(Icon.branch) },
					{ type: "separator" },
					{ id: "copy", label: "复制 Session ID", icon: h(Icon.copy) },
					{ id: "open", label: "切换到该对话", icon: h(Icon.folder) },
					{ type: "separator" },
					// 归档 / 取消归档是同一位置的两态，与官方侧栏一致。
					// 「删除会话」已移除：DSH 没有删除会话的 API（详见 runtimeActions）。
					session.archived === true
						? { id: "unarchive", label: "取消归档", icon: h(Icon.archive) }
						: { id: "archive", label: "归档会话", icon: h(Icon.archive) },
				];
				const handlers = {
					rename: actions.rename,
					fork: actions.fork,
					copy: actions.copyId,
					open: actions.openInApp,
					archive: actions.archive,
					unarchive: actions.unarchive,
				};
				/*
				 * portal 模式下 Menu 用 getAnchorRect 定位，不是 anchor 对象。
				 * anchor 必须是真实 DOM 元素（它会被当作触发器渲染），
				 * 传 { getBoundingClientRect } 会被 React 当成子元素 → error #31。
				 */
				return h(Menu, {
					open: true,
					portal: true,
					getAnchorRect,
					items,
					onSelect: (id) => {
						onClose();
						const fn = handlers[id];
						if (typeof fn === "function") fn();
					},
					onClose,
				});
			}

			// ── 自绘（主路径；官方菜单为可选）──
			const ref = React.useRef(null);
			/*
			 * 初始位置直接用按钮矩形算好，**不要先隐藏再显示**。
			 *
			 * 早期版本初始 pos 用 anchor 原值、`visibility:hidden`，靠 useLayoutEffect
			 * 量完再显示 —— 那会在弹框里闪一下，而且一旦 effect 里 node 为 null
			 * （首帧 ref 还没挂上），菜单就永远停在初始位置附近，
			 * 看起来像「位置不对」。
			 *
			 * 直接算：右下越界就翻到按钮左侧 / 上方，纯算术、无测量依赖。
			 */
			const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
			const initialPos = (() => {
				const margin = 8;
				const estWidth = 196; // .menu 固定宽度，见 CSS
				const estHeight = 8 * 32 + 6 * 8; // 7 项 + 2 分隔线，留一点余量
				const vw = typeof window === "undefined" ? 1920 : window.innerWidth;
				const vh = typeof window === "undefined" ? 1080 : window.innerHeight;
				let left = anchor.left;
				let top = anchor.bottom + 6;
				if (left + estWidth > vw - margin) left = Math.max(margin, anchor.right - estWidth);
				left = clamp(left, margin, Math.max(margin, vw - estWidth - margin));
				if (top + estHeight > vh - margin) top = Math.max(margin, anchor.top - estHeight - 6);
				top = clamp(top, margin, Math.max(margin, vh - estHeight - margin));
				return { left, top };
			})();
			const [pos, setPos] = useState(initialPos);

			/*
			 * 挂载后用真实宽高校正一次（初始位置用的是估算值）。
			 * 与旧版的区别：这里**不再控制显隐**，只微调坐标，
			 * 所以即使 node 为 null 或测量不准，菜单也已经显示在正确位置附近，
			 * 不会出现「先隐藏、然后卡住不显示」。
			 */
			React.useLayoutEffect(() => {
				const node = ref.current;
				if (node === null) return;
				const width = node.offsetWidth;
				const height = node.offsetHeight;
				if (width === 0 || height === 0) return;
				let left = anchor.left;
				let top = anchor.bottom + 6;
				if (left + width > window.innerWidth - 8) left = Math.max(8, anchor.right - width);
				if (top + height > window.innerHeight - 8) top = Math.max(8, anchor.top - height - 6);
				setPos((current) => (current.left === left && current.top === top ? current : { left, top }));
			}, [anchor]);

			React.useEffect(() => {
				const onDown = (event) => {
					if (ref.current !== null && !ref.current.contains(event.target)) onClose();
				};
				const onKey = (event) => {
					if (event.key === "Escape") onClose();
				};
				const timer = setTimeout(() => {
					document.addEventListener("mousedown", onDown, true);
					document.addEventListener("keydown", onKey, true);
				}, 0);
				return () => {
					clearTimeout(timer);
					document.removeEventListener("mousedown", onDown, true);
					document.removeEventListener("keydown", onKey, true);
				};
			}, [onClose]);

			const item = (label, icon, onClick, extra) =>
				h("button", {
					type: "button",
					className: `mi${extra?.danger ? " danger" : ""}`,
					role: "menuitem",
					onClick: () => { onClose(); onClick(); },
				},
					h("span", { className: "ic" }, icon),
					h("span", { className: "lb" }, label),
					extra?.kb !== undefined ? h("span", { className: "kb" }, extra.kb) : null,
				);

			/*
			 * ⚠️ 这里**不能**用 `ReactDOM.createPortal`：
			 * client module 的模块表里没有 react-dom（见 apply 里 createRoot 那段注释），
			 * 只有 react。官方 primitives 内部能用是因为它自己 import 了 react-dom。
			 *
			 * 那菜单怎么才能稳定地以视口为参照？
			 * 答案不在菜单这边，而在遮罩那边：去掉 .dsb-sheet 的 backdrop-filter，
			 * 就没有任何祖先再创建包含块，position:fixed 自然回到视口级。
			 * （详见 CSS 里 .dsb-sheet 的注释。）
			 *
			 * 剩下的只是层叠顺序：给 .menu 足够高的 z-index 即可。
			 */
			return h("div", {
				ref,
				className: "menu",
				/*
				 * ⚠️ 这里**不能用 role="menu"**。
				 *
				 * 官方 primitives 的模态层选择器是：
				 *   modalSelector = "[role=dialog][aria-modal=true], [role=menu]"
				 * 也就是说 `[role="menu"]` 会被宿主当作**另一个模态层**接管键盘与焦点
				 * （useModalLayer / closeTopModal / isBehindModal 都按它算）。
				 *
				 * 我们的菜单本来就开在一个 role=dialog 的弹框里，于是变成两个模态
				 * 互相竞争：宿主反复关闭/重开顶层模态，表现就是点「更多」之后
				 * `Uncaught` 无限刷屏、页面卡死（用户报的第二个现象）。
				 *
				 * 改成 role="group" + aria-label：语义仍然清晰（一组菜单项），
				 * 但不进入宿主的模态栈。菜单项本身保留 role="menuitem"，
				 * 它不在那个选择器里，安全。
				 */
				role: "group",
				"aria-label": "会话操作",
				style: { left: pos.left, top: pos.top },
			},
				item("重命名", h(Icon.rename), actions.rename),
				item("分叉会话", h(Icon.branch), actions.fork),
				h("div", { className: "sp" }),
				item("复制 Session ID", h(Icon.copy), actions.copyId),
				item("切换到该对话", h(Icon.folder), actions.openInApp),
				h("div", { className: "sp" }),
				// 归档 / 取消归档两态
				session.archived === true
					? item("取消归档", h(Icon.archive), actions.unarchive)
					: item("归档会话", h(Icon.archive), actions.archive),
				/*
				 * 「删除会话」已下线（用户要求）。
				 *
				 * 曾经接过两版：
				 *   ① 官方 API —— 不存在；`workspaces.delete(sessionId)` 删的是工作区分组，
				 *      必报 workspace/not-found；
				 *   ② 复用第三方插件 deepseek-harness-zh_pro 的
				 *      `POST /dsh-zh/api/session.delete`（移进系统回收站 + 移除账本槽位），
				 *      或用本插件宿主的隔离接口兜底。
				 *
				 * 功能本身是通的，只是决定不在这个弹框里暴露删除入口 ——
				 * 侧栏那个菜单项已经有了，重复提供容易误点。代码已按此移除。
				 */
			);
		}

		// ───────────────────────────── 已归档筛选菜单
		/**
		 * 归档筛选的三态。
		 *
		 * 与官方侧栏「筛选会话」完全对齐（截图里的那三项：隐藏已归档 /
		 * 全部对话（显示已归档）/ 仅显示已归档）。
		 * 之所以做成三态下拉而不是顶部 Tab：
		 *   - Tab 表达的是「视图维度」，切来切去容易迷路；
		 *   - 归档与否是**过滤条件**，与「已确认 / 待补血缘」可以叠加。
		 */
		const ARCHIVED_FILTERS = [
			{ value: "hide", label: "隐藏已归档", icon: "hide" },
			{ value: "all", label: "全部对话（显示已归档）", icon: "all" },
			{ value: "only", label: "仅显示已归档", icon: "only" },
		];

		/**
		 * 搜索框右侧的筛选菜单。
		 *
		 * 定位/关闭逻辑与 RowMenu 的自绘路径完全一致（快照矩形 + fixed），
		 * 原因见 RowMenu 上面那段长注释：在宿主 Modal 里，官方 Menu 的
		 * portal 测量时序不可靠，自绘更稳。
		 *
		 * @param {{ anchor: object, value: string, counts: object, onChange: (v: string) => void, onClose: () => void }} props - 属性。
		 * @returns {object} React 元素。
		 */
		function FilterMenu({ anchor, value, counts, onChange, onClose }) {
			const ref = React.useRef(null);
			const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
			const initialPos = (() => {
				const margin = 8;
				const estWidth = 232;
				const estHeight = 3 * 30 + 12;
				const vw = typeof window === "undefined" ? 1920 : window.innerWidth;
				const vh = typeof window === "undefined" ? 1080 : window.innerHeight;
				let left = anchor.left;
				let top = anchor.bottom + 6;
				if (left + estWidth > vw - margin) left = Math.max(margin, anchor.right - estWidth);
				left = clamp(left, margin, Math.max(margin, vw - estWidth - margin));
				if (top + estHeight > vh - margin) top = Math.max(margin, anchor.top - estHeight - 6);
				top = clamp(top, margin, Math.max(margin, vh - estHeight - margin));
				return { left, top };
			})();
			const [pos, setPos] = useState(initialPos);

			React.useLayoutEffect(() => {
				const node = ref.current;
				if (node === null) return;
				const width = node.offsetWidth;
				const height = node.offsetHeight;
				if (width === 0 || height === 0) return;
				let left = anchor.left;
				let top = anchor.bottom + 6;
				if (left + width > window.innerWidth - 8) left = Math.max(8, anchor.right - width);
				if (top + height > window.innerHeight - 8) top = Math.max(8, anchor.top - height - 6);
				setPos((current) => (current.left === left && current.top === top ? current : { left, top }));
			}, [anchor]);

			React.useEffect(() => {
				const onDown = (event) => {
					if (ref.current !== null && !ref.current.contains(event.target)) onClose();
				};
				const onKey = (event) => {
					if (event.key === "Escape") onClose();
				};
				const timer = setTimeout(() => {
					document.addEventListener("mousedown", onDown, true);
					document.addEventListener("keydown", onKey, true);
				}, 0);
				return () => {
					clearTimeout(timer);
					document.removeEventListener("mousedown", onDown, true);
					document.removeEventListener("keydown", onKey, true);
				};
			}, [onClose]);

			const check = (name) =>
				name === "hide" ? h(Icon.archive) : name === "only" ? h(Icon.archive) : h(Icon.folder);

			return h("div", {
				ref,
				className: "menu filter",
				// 同 RowMenu：绝不能写 role="menu"，否则会被宿主当成第二个模态层
				role: "group",
				"aria-label": "筛选会话",
				style: { left: pos.left, top: pos.top },
			},
				ARCHIVED_FILTERS.map((option) =>
					h("button", {
						key: option.value,
						type: "button",
						className: `mi${value === option.value ? " on" : ""}`,
						role: "menuitemradio",
						"aria-checked": value === option.value ? "true" : "false",
						onClick: () => {
							onClose();
							onChange(option.value);
						},
					},
						h("span", { className: "ic" }, check(option.icon)),
						h("span", { className: "lb" }, option.label),
						counts[option.value] !== undefined
							? h("span", { className: "kb" }, String(counts[option.value]))
							: null,
						// 勾选标记固定在最后，视觉上与官方菜单一致
						h("span", { className: "ck" }, value === option.value ? h(Icon.check) : null),
					),
				),
			);
		}
		// ───────────────────────────── 单个会话行
		/**
		 * 分支树里的一行。
		 * @param {object} props - 属性。
		 * @returns {object} React 元素。
		 */
		function BranchRow({ session, depth, isRoot, rails, isLast, selected, isCurrent, turns, createdAt, onSelect, onClose, actions, expanded, onToggle, childCount, menuOpen, onRequestMenu, titleOverride, renaming, renameDraft, renameBusy, renameError, onRenameChange, onRenameCommit, onRenameCancel }) {
			/** 防重入：切换对话只能触发一次（连点会撞官方的引用释放竞态）。 */
			const navigatingRef = React.useRef(false);
			/**
			 * 重命名输入框。
			 *
			 * 用 ref + effect 手动 focus，而不是 `autoFocus` / 内联 callback ref：
			 * callback ref 每次渲染都是新函数，React 会先 `null` 再重挂，
			 * 结果每敲一个字都把光标抢回开头、还会重新全选。
			 */
			const renameInputRef = React.useRef(null);
			React.useEffect(() => {
				if (!renaming) return;
				const node = renameInputRef.current;
				if (node === null) return;
				node.focus();
				node.select();
			}, [renaming]);
			// 标题可能来自本地「刚改完还没被官方快照刷回来」的覆盖值
			const { base, suffix } = splitSuffix((titleOverride ?? session.title) ?? "");
			// 缩进：L5 之前每层 24px，L5 之后每层 8px 微递进（见 indentOf / TAIL_STEP）
			const indent = indentOf(depth);
			const showLevel = depth > CAP;
			const hasKids = childCount > 0;

			const openMenu = (event) => {
				event.preventDefault();
				event.stopPropagation();
				/*
				 * ⚠️ 必须**快照**成普通对象，不能直接把 DOMRect 传下去。
				 *
				 * `getBoundingClientRect()` 返回的是 DOMRect —— 在部分引擎里它是
				 * **活对象**（读取属性时才去算当前布局），而且一旦被存进 React state，
				 * 后续任何滚动/重排都会让它的值漂移。
				 *
				 * 官方 Menu 在 portal 模式下会 `getAnchorRect()` **再调用一次**，
				 * 并拿它算 `left/top`（见 primitives 的 Menu 实现：
				 * `if (getAnchorRect !== void 0) r = getAnchorRect();`）。
				 * 传入活 DOMRect 时，这次重算可能与按钮已经对不上，
				 * 菜单就会飘到左下角（现象：菜单出现在弹框底部，而不是「…」旁边）。
				 *
				 * 快照后坐标是**点击那一刻**的真实视口坐标，永远稳定。
				 */
				const box = event.currentTarget.getBoundingClientRect();
				const rect = {
					left: box.left,
					top: box.top,
					right: box.right,
					bottom: box.bottom,
					width: box.width,
					height: box.height,
					x: box.x,
					y: box.y,
				};
				// 状态提升到 BranchDialog：菜单要渲染在 .tree 之外，
				// 否则会被 overflow-y:auto 裁剪掉（点了没反应）。
				onRequestMenu(session, actions(session), rect);
			};

			return h("div", {
				// 给 DOM 打个标记：分叉后要按 id 找到这一行并滚到眼前（见 pendingReveal）
				"data-dsb-row": session.sessionId,
				className:
					`blk${isRoot ? " root" : ""}` +
					`${selected ? " sel" : ""}` +
					`${isCurrent ? " current" : ""}` +
					`${session.archived ? " archived" : ""}`,
				/*
				 * 缩进用 padding-left，**所有行宽度都是 100%**：
				 * 右侧 `.right` 的可用空间因此逐行一致，血缘点 / 时间 / 轮数才能成列。
				 * （曾经用 margin + calc 收窄，结果越深的行右侧被裁得越多。）
				 *
				 * 导轨 .rail 与拐角 .corner 是相对行盒绝对定位的，
				 * 行盒左边缘在容器最左侧，所以它们的 left 用绝对像素 ——
				 * 见下面 rail / corner 的 style。
				 */
				style: { paddingLeft: `${8 + indent}px` },
				/*
				 * 右键任意一行 → 在光标处弹出同一个「更多操作」菜单。
				 *
				 * 复用 RowMenu，只是把锚点换成鼠标位置：构造一个零尺寸的矩形，
				 * 让菜单的定位算法（贴在 bottom 下方 + 越界翻转）照常工作。
				 *
				 * 已归档行也允许右键 —— 那是「取消归档」的入口，
				 * 不能因为行本身不可点就把它一起禁掉。
				 */
				onContextMenu: (event) => {
					event.preventDefault();
					event.stopPropagation();
					const x = event.clientX;
					const y = event.clientY;
					onRequestMenu(session, actions(session), {
						left: x,
						right: x,
						top: y,
						bottom: y,
						width: 0,
						height: 0,
						x,
						y,
					});
				},
				/*
				 * 单击 = 选中，双击 = 切换对话。
				 *
				 * 之前单击直接切走：想在本弹框里挑一条看看、或者右键开菜单，
				 * 手一滑就被带走了 —— 而且切换必然要关掉弹框，等于整个界面重置。
				 * 现在单击只改高亮，双击才真的切（并要求会话未归档）。
				 */
				onClick: () => {
					onSelect(session.sessionId);
				},
				onDoubleClick: () => {
					// 已归档会话不可切换：侧栏里没有它的行，
					// 走 openSession 兜底会因为归档会话不在活动视图里
					// 触发 "Session reference ... is released"。
					if (session.archived) {
						logDebug(`[${PLUGIN_ID}] ${session.sessionId.slice(8, 16)} 已归档，跳过切换`);
						return;
					}

					// 防重入：切换过程中再点无效。
					if (navigatingRef.current) return;
					navigatingRef.current = true;

					onSelect(session.sessionId);

					// 顺序：先关弹框 → 再切对话。
					//
					// 反过来（先切再关）会让两条链路在同一帧里打架：
					//   openSession 内部 selection.set() 通知侧栏
					//     → SidebarSessionViews.select → prune → dispose（释放引用）
					//   同时弹框卸载又触发一轮 React 重渲染
					//   引用就在中间被释放，报 "Session reference ... is released"。
					//
					// 先卸载弹框让 React 树安静下来，下一帧再切，互不干扰。
					if (typeof onClose === "function") onClose();
					setTimeout(() => {
						actions(session).openInApp();
					}, 32);
				},
			},
				/*
				 * 树线：祖先列的竖线（.rail）+ 本行拐角（.corner）。
				 *
				 * 位置与缩进共用 indentOf()：第 d 层的列轴 = indentOf(d) - 4，
				 * 而内容从 8 + indentOf(d) 开始，横臂要从列轴正好接到内容
				 * → 长度 = (8 + indentOf(d)) - (indentOf(d) - 4) = 12px。
				 * 常数项之差与 STEP 无关，所以横臂恒为 12px。
				 * 竖线与拐角落在同一根轴上，不会出现「线断在拐角旁边」。
				 *
				 * ⚠️ 这里曾经写成 `Math.min(level, CAP) * STEP`，与同样封顶的
				 * 缩进配套；现在缩进在 L5 之后仍有微递进，竖线必须同步用
				 * indentOf()，否则 L6 以下的线会全部挤在同一列。
				 *
				 * 有没有竖线由 treeLines 算好（按可见层级，不是原始父子链），
				 * 本行是最后一个子节点时只有向上的竖直段（└），否则上下都画（├）。
				 */
				/*
				 * 祖先列的竖线（.rail）。
				 *
				 * 与下面折角**共用 treeColumnX**，保证同一层级的线严格同列：
				 * 本行折角画在 treeColumnX(depth)，
				 * 子行挂在我下面的竖线也画在 treeColumnX(depth)。
				 *
				 * ⚠️ 曾经把两者写成不同式子（rail 用 indentOf(level)、
				 * corner 用 indentOf(depth)），差了一个 STEP，
				 * 上一行竖线接不到下一行折角，画面全是断线。
				 */
				rails.map((level) =>
					h("i", {
						key: `rail-${level}`,
						className: "rail",
						"aria-hidden": "true",
						style: { left: `${treeColumnX(level)}px` },
					}),
				),
				/*
				 * 折角（└ 或 ├）。
				 *
				 * 与祖先竖线共用 treeColumnX —— 本行的折角、
				 * 以及将来子行挂在我下面的竖线，都在同一列，
				 * 上下连起来是一条连续的线。
				 *
				 * 横臂从这一列向右伸到本行内容起点（8 + indentOf(depth)），
				 * 长度 = 8 + STEP - TREE_OFFSET = 20px（见 .blk .corner 注释）。
				 */
				depth > 0
					? h("i", {
						className: `corner${isLast ? "" : " down"}`,
						"aria-hidden": "true",
						style: { left: `${treeColumnX(depth)}px` },
					})
					: null,

				showLevel ? h("span", { className: "lv" }, `L${depth}`) : null,
				/*
				 * 箭头位：**只有真的能展开的行才渲染**。
				 *
				 * 叶子行（无子节点）不再保留占位 —— 用户明确要求
				 * 「没有展开图标就别留那块空白」，叶子行的标题因此左移一格，
				 * 与有子节点的兄弟不再左对齐。
				 *
				 * 取舍：对齐 vs 省宽度。原来的 .ghost 占位是为了对齐，
				 * 代价是每一行都多占 12px（9px 宽 + 3px 负边距补偿）；
				 * 现在按用户偏好选择了省宽度。
				 */
				hasKids
					? h("span", {
						className: `chev${expanded ? " open" : ""}`,
						// 双击展开箭头不该被当成「双击切换会话」
						onDoubleClick: (event) => event.stopPropagation(),
						onClick: (event) => { event.stopPropagation(); onToggle(session.sessionId); },
					}, h(Icon.chevron))
					: null,

				// fork 胶囊：只对真正 fork 出来的会话显示
				session.seedEnd > 0
					? h("span", { className: "cap" }, `fork @ T${session.forkTurn ?? "?"}`)
					: null,

				/*
				 * 标题区：平时是文本，重命名时就地变成输入框。
				 *
				 * 就地编辑（而不是像上一版那样「关掉弹框 + 去双击侧栏行」）
				 * 是这里的关键：上一版把弹框关了，等 60ms 去点侧栏，
				 * 一旦侧栏没渲染出那一行（归档 / 其它工作区 / 未展开），
				 * 用户看到的就是「弹框消失、什么都没发生」。
				 * 现在改名全程留在弹框里，Enter 确认、Esc 取消，失败会显示原因。
				 */
				renaming
					? h("span", { className: "title editing" },
						h("input", {
							ref: renameInputRef,
							className: `ren${renameError !== null && renameError !== undefined ? " bad" : ""}`,
							value: renameDraft,
							placeholder: "输入新标题…",
							disabled: renameBusy === true,
							// 行上的 onClick/onDoubleClick 会选中/切换，输入框里必须拦住
							onClick: (event) => event.stopPropagation(),
							onDoubleClick: (event) => event.stopPropagation(),
							onChange: (event) => onRenameChange(event.target.value),
							onKeyDown: (event) => {
								event.stopPropagation();
								if (event.key === "Enter") {
									event.preventDefault();
									onRenameCommit();
									return;
								}
								if (event.key === "Escape") {
									event.preventDefault();
									onRenameCancel();
								}
							},
						}),
						renameBusy === true
							? h("span", { className: "renhint" }, "保存中…")
							: renameError
								? h("span", { className: "renhint bad", title: String(renameError) }, String(renameError))
								: h("span", { className: "renhint" }, "Enter 确认 · Esc 取消"),
					)
					: h("span", { className: "title" },
						base,
						suffix !== "" ? h("span", { className: "sfx" }, suffix) : null,
						// 「当前」徽标：标识这条就是主对话区正在显示的会话。
						// 和「已归档」同时出现也不冲突（归档的当前会话理论上不该有，
						// 但宿主状态可能滞后一帧，两个标记并列比互相压制更安全）。
						isCurrent ? h("span", { className: "cur" }, "当前") : null,
						session.archived ? h("span", { className: "arc" }, "已归档") : null,
						// 子代理计数：血缘文件里 origin=subagent 的子支数。
						// 放在标题区——右侧信息列的「日期│距今│轮数」要保持行间对齐，
						// 非定宽的 ⚡N 挤进去会把整列顶歪（实测踩坑）。
						(() => {
							const sa = subagentCounts.get(session.sessionId.replace(/^session-/, "")) ?? 0;
							return sa > 0 ? h("span", { className: "arc sa", title: `子代理会话 ${sa} 条` }, `⚡${sa}`) : null;
						})(),
					),

				h("span", { className: "right" },
					h("span", { className: "meta" },
						// 血缘：圆点 + 文本。「续接/官方」是多数派，文本精简为只剩圆点
						//（悬停 title 保留语义），其余少见来源仍带文字便于辨认。
						(() => {
							const src = session.lineageSource;
							const labels = { log: "日志", seed: null, manual: "手动", official: null, recorded: "记录" };
							const tips = {
								log: "血缘：日志头 parentSession",
								seed: "血缘：续接（本地文件，种子前缀继承还原）",
								manual: "血缘：手动写入（本地文件）",
								official: "血缘：官方快照 parentId",
								recorded: "血缘：localStorage 历史记录",
							};
							const dotClass = src === "log" || src === "seed" || src === "official" ? "ok" : src === "recorded" || src === "manual" ? "infer" : "none";
							// 已知来源查表取文本（seed/official 刻意为 null = 只留圆点）；
							// 只有「未知来源」才回退「未关联」——不能 ?? 兜底，否则会把
							// 刻意留空的 null 也误判成未知（v0.3.2 实测踩坑）
							const known = typeof src === "string" && src in labels;
							const text = isRoot ? "根" : known ? labels[src] : "未关联";
							const tip = isRoot ? "根会话（无父指针）" : known ? tips[src] : "血缘：未关联";
							return h("span", { className: "it", title: tip },
								h("span", { className: `dot ${dotClass}` }),
								text !== null ? h("span", { className: "k" }, text) : null,
							);
						})(),
						/*
						 * 时间区：去掉「创建 / 更新」两个标签，只用竖线分隔。
						 *
						 * 依序是「创建日 → 更新距今 → 轮数」：
						 *
						 *     根  11-29 │ 3 分钟 │ 112 轮
						 *
						 * 为什么敢去掉标签：相对时间（3 分钟 / 8 天）自带「更新」语义，
						 * 而月-日那个位置又只在日期上出现 —— 两者形态不同，不会误读。
						 * 完整时间仍放 title，悬停能确认到底哪个是哪个。
						 *
						 * 顺带省掉两段固定文案，右侧信息区在窄弹框里少压 40px，
						 * 时间列也不会再被挤成省略号。
						 */
						// ① 创建日（月-日）：给分支一个先后参照
						h("span", { className: "it date", title: `创建：${absoluteTime(createdAt)}` },
							h("span", { className: "v mono" }, shortDate(createdAt)),
						),
						h("span", { className: "sep" }),
						// ② 更新距今（相对时间，口径同左侧栏）
						h("span", { className: "it rel", title: `更新：${absoluteTime(session.lastUpdated)}` },
							h("span", { className: "v" }, relativeTime(session.lastUpdated)),
						),
						h("span", { className: "sep" }),
						// ③ 轮数：定宽右对齐，数字宽度变化时其它列不会跟着错位
						h("span", { className: "it turns" },
							h("span", { className: "v" }, String(turns)),
							h("span", { className: "k" }, "轮"),
						),
						// ④ 子代理数已移到标题区（⚡N）：右侧各列保持行间对齐
					),
					h("span", { className: "acts" },
						/*
						 * 「更多操作」按钮。
						 *
						 * ⚠️ 这里**不用官方 Tooltip**，只用原生 title。
						 *
						 * 之前用 `Tooltip portal:true` 解决「提示被下一行盖住」，
						 * 但实测在宿主 Modal 内部它会引发两个新问题：
						 *   1. portal 模式依赖 overlays 上下文与测量时序，
						 *      在别人开的对话框里容易抛异常（控制台里那串
						 *      无消息的 `Uncaught` 就出现在点开本按钮之后）；
						 *   2. 每次 hover 都会挂/卸浮层节点 → 触发我自己的
						 *      MutationObserver → 再扫描 → 再挂载，形成刷屏。
						 *
						 * 原生 `title` 由浏览器绘制，不参与我们的 DOM，
						 * 既不会被行遮挡，也不会引发观察器循环。
						 * 无障碍仍由 aria-label 提供。
						 */
						h("button", {
							type: "button",
							className: `ib${menuOpen ? " on" : ""}`,
							"aria-label": "更多操作",
							title: "更多操作",
							// 双击「更多」不该被当成双击切换会话
							onDoubleClick: (event) => event.stopPropagation(),
							onClick: openMenu,
						}, h(Icon.more)),
					),
				),
			);
		}

		// ───────────────────────────── 弹框主体
		/**
		 * 分支管理弹框。
		 * @param {object} props - 属性。
		 * @returns {object | null} React 元素。
		 */
		function BranchDialog({ open, onClose, rawSessions, workspaceId, workspaceCwd, workspaceTitle }) {
			const [query, setQuery] = useState("");
			const [selected, setSelected] = useState(null);
			const [collapsed, setCollapsed] = useState(() => new Set());
			const [tab, setTab] = useState(() => readViewStore().tab);
			/**
			 * 就地重命名：`{ id, draft, busy, error }`，`null` 表示没有在改名。
			 *
			 * 为什么不复用官方的 SessionRenameDialog：它是宿主自己的模态，
			 * 与本弹框（也是 role=dialog + aria-modal）叠在一起时键盘/焦点会被
			 * 官方模态层抢走；更关键的是它靠「双击侧栏那一行」触发，
			 * 而侧栏行在归档 / 未展开 / 其它工作区时根本不存在 ——
			 * 上一版就是这样「弹框一关，什么也没发生」。
			 */
			const [rename, setRename] = useState(null);
			/**
			 * 改完名但官方快照还没刷回来时的本地标题覆盖：sessionId → 新标题。
			 *
			 * 不这么做的话，保存成功后标题会先闪回旧值，等宿主推一次快照才更新。
			 */
			const [titleOverrides, setTitleOverrides] = useState(() => new Map());
			/** 行内菜单：渲染在 .tree 之外，避免被滚动容器裁剪。 */
			const [rowMenu, setRowMenu] = useState(null);
			// 注：这里原本还有 pendingDelete / deleteAcked 两个状态，
			// 服务于「删除会话」确认框。DSH 官方没有删除会话的能力（详见
			// runtimeActions 里关于 remove 的说明），整套删除 UI 已移除。

			/*
			 * 已归档筛选（三态，对齐官方侧栏「筛选会话」）：
			 *   - "all"  ：全部对话（显示已归档）—— **默认**
			 *   - "hide" ：隐藏已归档
			 *   - "only" ：仅显示已归档
			 *
			 * ⚠️ 为什么默认是 "all" 而不是 "hide"：
			 *
			 *   实测（`dsh-plugins` 工作区）：
			 *     - 62 条会话已归档；
			 *     - 22 个 fork 子会话的父会话 **全部**已归档；
			 *     - 父子都未归档的 fork：**0 个**。
			 *
			 *   所以一旦默认隐藏归档行，**所有** fork 的父节点都会从画面上消失，
			 *   每条分支都像是孤儿根节点 —— 整棵树看起来就是一条平铺列表
			 *   （用户报过「一行缩进都看不到，全是平铺」，根因就是这个）。
			 *
			 *   默认全显、归档行淡色，骨架才立得住；想清静再去菜单里切「隐藏已归档」。
			 *
			 * ⚠️ 另一个踩过的坑：之前归档是顶部**第四个 Tab**，而且两个 state
			 *   （`tab` + `showArchived`）互相打架 —— 点「已归档」时把 `tab` 写回
			 *   "all"，受控的 SegmentedTabs 立刻弹回第一个 Tab，永远进不去。
			 *   现在归档只是「过滤条件」，与 Tab（全部/已确认/待补血缘）正交，互不干扰。
			 */
			const [archivedFilter, setArchivedFilter] = useState(() => readViewStore().archived);
			/** 筛选菜单的锚点矩形（null = 菜单关着）。 */
			const [filterAnchor, setFilterAnchor] = useState(null);
			/**
			 * 面板宽度（px）。
			 *
			 * 为什么需要：720px 是写死的，长标题只能省略号截断，
			 * 而用户往往想看清完整标题。改成可拖拽调宽。
			 *
			 * 初值从 localStorage 读回 —— 关掉弹框再打开仍是上次的宽度，
			 * 不用每次重新拖。越界值会被 readViewStore 夹回合法区间。
			 */
			const [panelWidth, setPanelWidth] = useState(() => readViewStore().width);
			/**
			 * 面板右缘拖拽：按住手柄左右移动即改宽度。
			 *
			 * 实现要点：
			 *   · 用 pointer capture，鼠标移出窗口也不会丢事件；
			 *   · 只在 mousemove 里 setState，宽度由 React 重渲染；
			 *   · 上限 = 视口宽 - 40，避免拖到屏幕外；
			 *   · 下限 520，低于这个值树的行会被挤烂。
			 *
			 * 拖宽后多出来的空间由 flex 自动分给 .title（flex:1），
			 * .right（时间/轮数）是 flex:0 1 auto，位置不受影响 ——
			 * 这正是用户要的「只增长名称部分」。
			 *
			 * @param {React.PointerEvent} event - 手柄上的按下事件。
			 */
			const beginResizePanel = (event) => {
				event.preventDefault();
				event.stopPropagation();
				const handle = event.currentTarget;
				const startX = event.clientX;
				const startWidth = panelWidth;
				/** 当前拖动到的宽度，松手时用它落盘（state 读取有延迟）。 */
				let latest = startWidth;
				const MIN = PANEL_WIDTH_MIN;
				const MAX = Math.max(MIN, window.innerWidth - 40);
				document.documentElement.classList.add("dsb-resizing");
				handle.classList.add("on");
				if (typeof handle.setPointerCapture === "function") {
					try {
						handle.setPointerCapture(event.pointerId);
					} catch {
						// 某些环境不支持 pointer capture，退回全局监听
					}
				}
				const onMove = (moveEvent) => {
					const next = Math.round(startWidth + (moveEvent.clientX - startX));
					latest = Math.min(MAX, Math.max(MIN, next));
					setPanelWidth(latest);
				};
				const onUp = () => {
					document.documentElement.classList.remove("dsb-resizing");
					handle.classList.remove("on");
					window.removeEventListener("pointermove", onMove);
					window.removeEventListener("pointerup", onUp);
					window.removeEventListener("pointercancel", onUp);
					/*
					 * 只在拖动**结束**时落盘，而不是每次 move 都写 ——
					 * 一次拖动会产生几十次 move 事件，逐次写 localStorage
					 * 既无必要也拖慢手感。
					 */
					if (latest !== startWidth) saveViewStore({ width: latest });
				};
				window.addEventListener("pointermove", onMove);
				window.addEventListener("pointerup", onUp);
				window.addEventListener("pointercancel", onUp);
			};

			/*
			 * 视图选择的落盘包装。
			 *
			 * 所有改 tab / 改归档筛选的地方都必须走这两个函数，
			 * 否则「这次选了、下次又忘了」—— 状态更新和存档必须成对出现。
			 * （之前就是因为只 setState 不落盘，重开一次弹框选择就丢了。）
			 */
			const changeTab = (value) => {
				setTab(value);
				saveViewStore({ tab: value });
			};
			const changeArchivedFilter = (value) => {
				setArchivedFilter(value);
				saveViewStore({ archived: value });
			};

			// 纯 client：数据由宿主的 sessions 快照直接传入，没有 fetch、没有等待、没有失败路径
			// 归属关系优先用工作区自带的 sessionIds（官方数据），cwd 只作兜底
			const workspaceSessionIds = useMemo(() => {
				if (typeof workspaceId !== "string") return undefined;
				for (const item of feedWorkspaces) {
					const id = item?.workspaceId ?? item?.id;
					if (id !== workspaceId) continue;
					const ids = item?.sessionIds;
					if (Array.isArray(ids) && ids.length > 0) return new Set(ids);
				}
				return undefined;
			}, [workspaceId, feedWorkspaces]);

			/**
			 * 当前主视图正在查看的会话 id。
			 *
			 * 官方判据（与 ui-workspace 内部完全一致）：
			 *   `Object.values(list.byId).find((s) => (s.retainedBy.mainView ?? 0) > 0)?.id`
			 *
			 * 「retainedBy」是会话被谁持有的引用计数，mainView 表示主对话区。
			 * 不要用「最后一条 updatedAt」或「当前 selected」去猜 ——
			 * 前者会指向刚跑完的后台任务，后者是用户在本弹框里点的那一行，
			 * 语义都不是「你现在正在看的对话」。
			 *
			 * @returns {string | undefined} 当前会话 id。
			 */
			const currentSessionId = useMemo(() => {
				const list = Array.isArray(rawSessions) ? rawSessions : [];
				for (const item of list) {
					if (item === null || typeof item !== "object") continue;
					const retained = item.retainedBy?.mainView ?? 0;
					if (retained > 0) {
						const id = item.sessionId ?? item.id;
						if (typeof id === "string") return id;
					}
				}
				return undefined;
			}, [rawSessions]);

			/**
			 * 全部会话（含归档），归一化后带上 `archived` 标记。
			 * 归档标记来自 workspaces 快照的 `archivedSessionIds`。
			 *
			 * ⚠️ 这里必须显式订阅归档集合。
			 *
			 * `feedArchived` 是**模块级普通变量**（不是 React state），
			 * `useMemo` 不知道它变了。之前依赖数组里只有 rawSessions / cwd / ids，
			 * 于是「归档」或「取消归档」之后，`archived` 标记不会重算，
			 * 界面看起来毫无反应 —— 用户报的「已归档会话无法还原」正是这个：
			 * 其实后台已经取消了归档，只是弹框还拿着旧的 archived 标记。
			 *
			 * `archivedVersion` 由订阅回调递增，作用是让这个 memo 失效。
			 */
			const archivedVersion = useArchivedVersion();
			const allSessions = useMemo(() => {
				const normalized = normalizeSessions(rawSessions, workspaceCwd, workspaceSessionIds);
				return normalized.map((session) => ({
					...session,
					archived: feedArchived.has(session.sessionId),
				}));
			}, [rawSessions, workspaceCwd, workspaceSessionIds, archivedVersion]);

			/**
			 * 从宿主补齐轮数。
			 *
			 * 客户端只有「打开过的会话」才有 `sessionStats` 投影，
			 * 其余全是 0（原因见 TURNS_URL 的注释）。这里在弹框打开后
			 * 把所有会话 id 发给宿主，宿主读日志数 `turn/end` 再回填。
			 *
			 * ⚠️ 这里踩过一个很隐蔽的坑，改法记在下面：
			 *
			 *   最初每次 effect 执行都 `new AbortController()` 并在 cleanup 里
			 *   `abort()`。看起来合理（避免竞态），实际上把首轮请求全打断了：
			 *   弹框刚打开时 `rawSessions` / `archivedVersion` 会抖动几轮，
			 *   `sessionIdsKey` 跟着变，effect 重跑 → 上一个请求被 abort。
			 *   结果「第一次打开永远是 0 轮，关掉重开才正常」——
			 *   因为重开时数据已经稳定，请求才有机会跑完。
			 *
			 *   现在的做法：
			 *     1. 结果写进**模块级** `turnsCache`，不随组件卸载丢失；
			 *     2. **不 abort**，只用一个 cancelled 标记忽略迟到结果；
			 *     3. 同一批 id 只发一次请求（`turnsRequested` 去重）；
			 *     4. state 用 cache 初始化，重开弹框时立刻就有值。
			 *
			 * 失败时静默保持 0 —— 轮数是锦上添花的信息，不能因为它挂掉整个弹框。
			 */
			/*
			 * 只用一个版本号驱动重渲染；真正的数据在模块级 turnsCache 里。
			 *
			 * 为什么不用 `useState({...})` 存数据本身：
			 * 之前那样写时，弹框首帧渲染完成后请求才回来，setState 虽然执行了，
			 * 但如果组件在此期间被卸载/重建（宿主多推一次快照就会重建），
			 * 新实例的 state 是空的 —— 于是「第一次打开永远 0 轮，重开才正常」。
			 * 缓存放模块级 + 渲染期直接读，就与组件生命周期解耦了。
			 */
			const [, bumpTurns] = useState(0);
			/*
			 * 订阅轮数变化。
			 *
			 * 数据本身在模块级 `turnsCache`，渲染时直接读（见 turnsOf），
			 * 所以**第一帧**就有本地存档里的旧值，不会先闪一片 0。
			 * 这个订阅只负责在后台批次回来时触发一次重渲染，把新数字顶上去。
			 */
			useEffect(() => {
				const listener = () => bumpTurns((value) => value + 1);
				turnsListeners.add(listener);
				return () => {
					turnsListeners.delete(listener);
				};
			}, []);
			const sessionIdsKey = useMemo(
				() => allSessions.map((session) => session.sessionId).join(","),
				[allSessions],
			);
			useEffect(() => {
				if (sessionIdsKey === "") return undefined;
				const sessionIds = sessionIdsKey.split(",");
				// 血缘文件没就绪（首次拉取失败/宿主还在扫描）→ 每次打开弹框重试一次
				if (!lineageReady) fetchLineage();

				/*
				 * 增量检索：只有「有更新的会话」才需要重新问宿主。
				 *
				 * 判据就是会话自己的 `lastUpdated`：宿主每结束一轮就刷新它，
				 * 而轮数也在同一时刻增长 —— 两者同源。所以
				 *
				 *     lastUpdated <= 存档里记的 lastUpdated
				 *
				 * 的会话，轮数**不可能**变过，存档里的值就是准确的，跳过。
				 *
				 * 这样一次打开通常只需要请求 0~2 个会话（就是你刚聊过的那几条），
				 * 而不是把 106 个全查一遍。
				 */
				const updOf = {};
				const staleIds = [];
				for (const session of allSessions) {
					const id = session.sessionId;
					const upd = typeof session.lastUpdated === "number" ? session.lastUpdated : undefined;
					if (upd !== undefined) updOf[id] = upd;
					const cached = turnsCache[id];
					const mark = turnsUpdatedAt[id];
					if (
						typeof cached !== "number" ||
						typeof mark !== "number" ||
						upd === undefined ||
						// 0 表示官方没给时间戳（字段缺失时的兜底值），不可信：
						// 这种会话永远算「可能有更新」，宁可多问一次
						upd === 0 ||
						upd > mark ||
						/*
						 * 创建时间还缺 → 也要拉一次。
						 *
						 * 它和轮数一起由宿主返回；老存档里没有这一段，
						 * 不补的话「创建」列会一直空着。补过之后就落盘，
						 * 以后不会再因为这条额外发起请求。
						 */
						typeof createdAtCache[id] !== "number"
					) {
						staleIds.push(id);
					}
				}

				/*
				 * 存档太旧（或从来没有过）→ 整批对账一次。
				 * 宿主侧有 mtime 缓存，全量也就 5ms 级，代价可以忽略；
				 * 这一步用来兜底「存档不可信」的情况（时钟跳变、上次写到一半退出等）。
				 */
				const needsFull = Date.now() - turnsFullAt > FULL_REFRESH_TTL_MS;
				const target = needsFull ? sessionIds : staleIds;
				if (needsFull) {
					// 记下来（并落盘）：下次全量对账要等这个时间戳过期，
					// 否则每次打开都全量，增量就白做了
					turnsFullAt = Date.now();
					saveTurnsStore();
				}

				if (target.length === 0) {
					if (!turnsSkipLogged) {
						turnsSkipLogged = true;
						logDebug(
							`[${PLUGIN_ID}] 轮数无变化：${sessionIds.length} 个会话的 lastUpdated 都没变，跳过请求`,
						);
					}
					return undefined;
				}
				turnsSkipLogged = false;

				/*
				 * 把判断结果打出来（只在结论变化时打，避免弹框被宿主重挂两次刷屏）。
				 * 这条日志是这套增量逻辑的「证据」：正常情况下它应该显示
				 * 「106 个会话中 0~2 个有更新」，而不是把 106 个全查一遍。
				 */
				const decision = needsFull ? "全量对账" : `增量 ${target.length}/${sessionIds.length}`;
				if (turnsDecisionLogged !== decision) {
					turnsDecisionLogged = decision;
					logDebug(
						needsFull
							? `[${PLUGIN_ID}] 轮数全量对账：${target.length} 个会话（距上次全量已超 ${Math.round(FULL_REFRESH_TTL_MS / 60000)} 分钟）`
							: `[${PLUGIN_ID}] 轮数增量检索：${sessionIds.length} 个会话中 ${target.length} 个有更新，其余用本地存档`,
					);
				}

				/*
				 * 请求交给模块级函数发，**不因组件卸载而取消**。
				 *
				 * 之前失败日志写在 `if (!cancelled)` 里，而弹框会被宿主重新挂载
				 * （一次打开会渲染两轮），旧实例的 cancelled 早已是 true ——
				 * 于是请求真失败了也一个字都不打，界面只是安静地显示 0 轮，
				 * 完全无法排查。现在进度/结果一律无条件打印。
				 *
				 * 刷新是**分块增量**的：先刷没有缓存的，再刷有旧值的，
				 * 每批回来就落盘并 bump 一次（见 refreshTurns）。
				 */
				refreshTurns(target, updOf);
				return undefined;
				// allSessions 故意不进依赖：只按 id 集合变化决定是否重算，
				// 行内容更新时由 bumpTurns 驱动重渲染
			}, [sessionIdsKey]);

			/**
			 * 取某会话的轮数。
			 *
			 * 优先级：宿主缓存的真实值 > 投影里的值（可能为 0）。
			 * 直接读模块级 turnsCache，不经过 state —— 见上面 bumpTurns 的说明。
			 *
			 * @param {object} session - 会话节点。
			 * @returns {number} 轮数。
			 */
			const turnsOf = (session) => {
				const cached = turnsCache[session.sessionId];
				if (typeof cached === "number" && cached >= 0) return cached;
				return typeof session.turns === "number" ? session.turns : 0;
			};

			/**
			 * 取某会话的创建时间。
			 *
			 * 官方客户端摘要里没有 `createdAt`（只有 updatedAt），所以主来源是
			 * 宿主从日志头读出来的缓存；拿不到才退回摘要里可能存在的字段。
			 *
			 * @param {object} session - 会话节点。
			 * @returns {number} 毫秒时间戳；未知返回 0。
			 */
			const createdAtOf = (session) => {
				const cached = createdAtCache[session.sessionId];
				if (typeof cached === "number" && cached > 0) return cached;
				return typeof session.createdAt === "number" ? session.createdAt : 0;
			};

			/**
			 * 当前视图要显示的会话。
			 *
			 * 关键：不能简单地把归档会话删掉。
			 * 如果 A 是父、B 是 A 的 fork，而 A 已归档，直接删 A 会让 B 变成孤儿根节点，
			 * 整棵树就散成平铺列表（实测「40 条，0 条父可解析」就是这么来的）。
			 *
			 * 正确做法：
			 *   - 「隐藏归档」模式下：归档会话本身不显示，但仍保留在集合里作为父节点，
			 *     它的子节点照常挂在它下面（通过 hidden 标记在渲染时压缩掉占位）；
			 *   - 「已归档」模式下：只显示归档的那些。
			 */
			// 始终传入**完整**会话集：树结构靠 parentId 串联，
			// 一旦按归档裁剪，父节点不在这批里，子节点就全成了孤儿根节点，
			// 分支树直接消失（「已归档」视图曾经踩过这个坑）。
			// 视图中显示哪些行由 hiddenIds 决定，不在这里裁剪。
			const sessions = allSessions;

			/**
			 * 要隐藏的行 —— 由「已归档筛选」三态决定。
			 *
			 * ⚠️ 这里的语义曾经整个搞反过（把「显示归档」当成开关名），
			 * 结果是默认视图把 62 条归档行全藏掉 → 22 个 fork 的父节点全没了
			 * → 树散成平铺。现在三态写清楚：
			 *
			 *   - `"all"`  ：**一条都不藏**。归档行照常渲染撑住父节点位置，
			 *               `.blk.archived` 负责淡色，点击由 BranchRow 自己拦掉。
			 *   - `"hide"` ：藏掉归档行，**但保留「还有活着的子孙」的那几个祖先**。
			 *   - `"only"` ：藏掉未归档行，只看归档。
			 *
			 * 「hide」为什么要给祖先开个口子（用户提的第 3 条需求）：
			 *
			 *   如果父节点已归档、子节点还活着，直接藏掉父节点，子节点就会被
			 *   visibleRows 的「顶替」逻辑提升成孤儿根节点 —— 分支关系看不出来了。
			 *   所以这类父节点**要显示**，作为这一条链路的骨架。
			 *
			 *   但只显示「这条链路需要的那几个祖先」，不是把整条归档分支都放出来：
			 *   判断标准是「它是不是某个**未归档**会话的真祖先」。归档的兄弟节点、
			 *   归档的其它分支因为下面没有活着的会话，照旧隐藏。
			 *
			 * 三种模式共用同一棵完整的树（`sessions` 始终是全集），血缘才不会断。
			 */
			const hiddenIds = useMemo(() => {
				// 全部对话 → 一行都不藏（默认，这是骨架立得住的关键）
				if (archivedFilter === "all") return new Set();

				if (archivedFilter === "only") {
					// 仅显示已归档：藏掉未归档行，归档行连同其祖先链一起保留
					return new Set(
						allSessions.filter((session) => !session.archived).map((session) => session.sessionId),
					);
				}

				/*
				 * 隐藏已归档：先算出「必须留下的归档祖先」。
				 *
				 * 做法：从每条**未归档**会话出发，沿 parentId 向上走，
				 * 整条路径上的祖先都标记为 keep。走完一遍，
				 * 没被标记到的归档会话才是真正可以藏的。
				 *
				 * 复杂度 O(会话数 × 深度)，工作区撑死几百条、深度个位数，可以忽略。
				 */
				const parentOf = new Map();
				for (const session of allSessions) {
					if (session.parentId === null) continue;
					parentOf.set(session.sessionId, session.parentId);
				}
				const keep = new Set();
				// 防环：血缘表是人写的本地记录，理论上可能出现互相指向
				const limit = allSessions.length + 1;
				for (const session of allSessions) {
					if (session.archived) continue;
					let cursor = parentOf.get(session.sessionId);
					let steps = 0;
					while (cursor !== undefined && steps < limit) {
						keep.add(cursor);
						cursor = parentOf.get(cursor);
						steps += 1;
					}
				}
				return new Set(
					allSessions
						.filter((session) => session.archived && !keep.has(session.sessionId))
						.map((session) => session.sessionId),
				);
			}, [allSessions, archivedFilter]);

			const archivedCount = useMemo(
				() => allSessions.filter((session) => session.archived && (workspaceSessionIds === undefined || workspaceSessionIds.has(session.sessionId))).length,
				[allSessions, workspaceSessionIds],
			);

			/**
			 * 「隐藏已归档」的过滤诊断。
			 *
			 * 只在数字变化时打一行，用来确认两件事：
			 *   1. 确实藏掉了一批归档会话；
			 *   2. 又保留了几条归档父节点（活链路需要的骨架）。
			 * 数字对不上时，问题在血缘或归档集合，不在渲染。
			 */
			const filterSignature = useRef("");
			useEffect(() => {
				if (archivedFilter !== "hide") return;
				const signature = `${allSessions.length}/${hiddenIds.size}`;
				if (filterSignature.current === signature) return;
				filterSignature.current = signature;
				const kept = Math.max(0, archivedCount - hiddenIds.size);
				logDebug(
					`[${PLUGIN_ID}] 隐藏已归档：共 ${archivedCount} 条归档，隐藏 ${hiddenIds.size} 条，` +
						`保留 ${kept} 条作为「还有未归档子会话」的父节点`,
				);
			}, [archivedFilter, hiddenIds, archivedCount, allSessions.length]);

			/**
			 * 分叉之后：把新行「亮出来」。
			 *
			 * `runtimeActions.fork` 在子会话创建后调用 `requestDialogReveal(childId)`，
			 * 但那一刻会话还没进快照 —— 树里也没有这一行。所以在这里消费它：
			 * 等 `allSessions` 里真的出现了这个 id，再做三件事：
			 *
			 *   1. 过滤器不能把它藏掉（当前是「仅显示已归档」就切回「全部对话」，
			 *      新 fork 出来的会话必然未归档）；
			 *   2. 展开它所有的祖先，否则它挂在一个折叠的节点下面，仍然看不见；
			 *   3. 选中它并滚到视野中央 —— 用户能立刻看到「树上多了一行」，
			 *      同时主对话区切过去之后，这一行会被标上「当前」。
			 *
			 * 全程不关闭弹框。
			 */
			useEffect(() => {
				if (pendingReveal === null) return;
				const childId = pendingReveal;
				if (!allSessions.some((session) => session.sessionId === childId)) return;

				pendingReveal = null;
				logDebug(`[${PLUGIN_ID}] 新分支已进入树：${childId.slice(8, 16)}，展开并选中它`);

				if (archivedFilter === "only") changeArchivedFilter("all");

				// 祖先链全部展开（父 → 祖父 → …）
				const parentOf = new Map();
				for (const session of allSessions) {
					if (session.parentId !== null) parentOf.set(session.sessionId, session.parentId);
				}
				setCollapsed((previous) => {
					const next = new Set(previous);
					let cursor = parentOf.get(childId);
					let steps = 0;
					while (cursor !== undefined && steps < allSessions.length + 1) {
						next.delete(cursor);
						cursor = parentOf.get(cursor);
						steps += 1;
					}
					return next;
				});
				setSelected(childId);

				// 等这一帧渲染完再滚（此时行才存在）
				window.setTimeout(() => {
					const target = String(childId).replace(/"/g, '\\"');
					const node = document.querySelector(`[data-dsb-row="${target}"]`);
					if (node === null || typeof node.scrollIntoView !== "function") return;
					try {
						node.scrollIntoView({ block: "center", behavior: "smooth" });
					} catch {
						node.scrollIntoView();
					}
				}, 80);
			}, [allSessions, archivedFilter]);

			

			/** 根会话标题：显示在标题栏路径的第二段（设计稿 `dsh-plugins / 修复…`）。 */
			const rootTitle = useMemo(() => {
				const roots = sessions.filter((session) => session.parentId === null);
				if (roots.length === 0) return "";
				roots.sort((left, right) => left.createdAt - right.createdAt);
				return roots[roots.length - 1].title ?? "";
			}, [sessions]);

			/**
			 * 全部根会话，按「这棵树最近有多活跃」倒序。
			 *
			 * 一个工作区通常有多个独立会话树，不能只挑一条。
			 * 排序用子树里最新的 `lastUpdated`，这样你正在用的那棵树排最上面——
			 * 而不是按创建时间把最早的老会话堆在顶部。
			 */
			const rootIds = useMemo(() => {
				const roots = sessions.filter((session) => session.parentId === null);

				// 每个根的子树里最新的更新时间
				const activityOf = new Map();
				for (const root of roots) {
					const subtree = buildRows(sessions, root.sessionId);
					let latest = root.lastUpdated;
					for (const row of subtree) {
						if (row.session.lastUpdated > latest) latest = row.session.lastUpdated;
					}
					activityOf.set(root.sessionId, latest);
				}

				return roots
					.slice()
					.sort((left, right) => (activityOf.get(right.sessionId) ?? 0) - (activityOf.get(left.sessionId) ?? 0))
					.map((session) => session.sessionId);
			}, [sessions]);

			/**
			 * 血缘可用性诊断：多少条的父节点在本工作区内可见。
			 *
			 * 只在**数字变化**时打印。弹框每次打开会被宿主渲染两轮，
			 * 无条件打印会让同一条信息出现两次，看起来像出错了。
			 */
			const lineageSignature = useRef("");
			useEffect(() => {
				const ids = new Set(sessions.map((s) => s.sessionId));
				let linked = 0;
				let orphan = 0;
				for (const s of sessions) {
					if (s.parentId === null) continue;
					if (ids.has(s.parentId)) linked += 1;
					else orphan += 1;
				}
				const signature = `${sessions.length}/${linked}/${orphan}`;
				if (lineageSignature.current === signature) return;
				lineageSignature.current = signature;
				logDebug(
					`[${PLUGIN_ID}] 弹框血缘：${sessions.length} 条，${linked} 条父可解析，${orphan} 条父不在本工作区` +
						// 空白会话被过滤了几条也一起报：这是「那个空会话还在不在」的判据
						(lastBlankSkipped > 0 ? `，已过滤空白 ${lastBlankSkipped} 条` : "") +
						(linked === 0 && orphan > 0 ? "（父会话被工作区过滤挡住 → 只能平铺）" : ""),
				);
			}, [sessions]);

			/** 把所有根各自的子树依次拼起来（森林，不是单棵树）。 */
			const rows = useMemo(() => {
				const out = [];
				const seen = new Set();
				for (const rootId of rootIds) {
					for (const row of buildRows(sessions, rootId)) {
						if (seen.has(row.session.sessionId)) continue;
						seen.add(row.session.sessionId);
						out.push(row);
					}
				}
				return out;
			}, [sessions, rootIds]);

			const childCounts = useMemo(() => {
				const counts = new Map();
				for (const session of sessions) {
					if (session.parentId === null) continue;
					counts.set(session.parentId, (counts.get(session.parentId) ?? 0) + 1);
				}
				return counts;
			}, [sessions]);

			// 折叠 + 归档隐藏。
			//
			// 关键约束：归档行不渲染，但**不能把它的子节点一起藏掉**，
			// 否则整棵树会散。子节点要「顶替」被隐藏父节点的位置：
			//
			//   R(0) → A(1) → B(2, 归档) → C(3)
			//                  ↓
			//   R(0) → A(1) → C(2)      C 顶到 B 该在的位置
			//
			// 用 carry 记录「本节点的子节点该落在第几级」：
			//   - 可见节点：carry = 自己的层级 + 1（正常缩进一层）
			//   - 隐藏节点：carry = 自己的层级（子节点不额外缩进，直接顶上来）
			//
			// 注意不能「按隐藏祖先个数扣减」：那在深树里会把层级拍平（踩过这个坑）。
			const visibleRows = useMemo(() => {
				const hidden = new Set();
				/**
				 * sessionId → 其子节点应处的层级。
				 *
				 * 这里有两个容易搞混的概念，必须分开：
				 *
				 *   - `compressed`：被隐藏的祖先**压掉**了几层。子节点要顶替父节点的位置，
				 *     所以每隐藏一个祖先就减 1。用于计算最终显示的缩进 `depth - compressed`。
				 *   - `childrenSlot`：本节点的子节点该从第几级开始算。可见节点 = 自身层级 + 1；
				 *     隐藏节点 = 自身层级（子节点直接顶上来，不再额外缩进）。
				 *
				 * ⚠️ 关键坑（实测踩过）：归档视图下，**父会话几乎总是已归档**——
				 * `dsh-plugins` 工作区 102 条会话里 62 条归档，22 个 fork 的父会话
				 * **全部**已归档。早期版本在父节点隐藏时直接把父的 `slot` 交给子节点，
				 * 于是子节点的 depth 也被抹成 0，整棵树渲染成一条平铺列表
				 * （现象：一行缩进都看不到）。
				 *
				 * 正确做法：隐藏只影响**显示与否**，不能影响**层级差值**。
				 * 所以隐藏节点仍然占一层（`childrenSlot = slot + 1`），
				 * 只是把 `compressed` 往下传，让子节点在视觉上顶到父的位置。
				 */
				const carry = new Map();
				const compressedOf = new Map();
				const out = [];

				for (const row of rows) {
					const parentId = row.session.parentId;

					// 父节点被折叠 → 整枝隐藏（折叠是用户主动行为，隐藏整棵子树）
					if (parentId !== null && hidden.has(parentId)) {
						hidden.add(row.session.sessionId);
						continue;
					}

					// 继承父节点的「被压缩层数」
					const parentCompressed = parentId === null ? 0 : (compressedOf.get(parentId) ?? 0);

					// 自己在树里的真实层级：根是 0，否则取父节点给出的落位
					const slot = parentId === null ? 0 : (carry.get(parentId) ?? row.depth);

					// 本节点自身是否要隐藏（归档 / 视图过滤）
					if (hiddenIds.has(row.session.sessionId)) {
						// 仍然占一层：子节点从 slot + 1 开始算
						carry.set(row.session.sessionId, slot + 1);
						// 自己没显示，所以往下传的压缩层数 +1
						compressedOf.set(row.session.sessionId, parentCompressed + 1);
						if (collapsed.has(row.session.sessionId)) hidden.add(row.session.sessionId);
						continue;
					}

					carry.set(row.session.sessionId, slot + 1);
					compressedOf.set(row.session.sessionId, parentCompressed);

					// 显示层级 = 真实层级 - 被隐藏祖先数（顶替效果）
					const shownDepth = Math.max(0, slot - parentCompressed);
					out.push(shownDepth === row.depth ? row : { ...row, depth: shownDepth });
					if (collapsed.has(row.session.sessionId)) hidden.add(row.session.sessionId);
				}
				return out;
			}, [rows, collapsed, hiddenIds]);

			/**
			 * 每行要在哪些列画竖线，以及本行是不是最后一个子节点。
			 *
			 * 竖线不能按「原始父子链」算：归档行被隐藏、父节点被折叠之后，
			 * 子节点会被提升到更浅的层级，真正决定画在哪一列的是**可见深度**。
			 * 所以顺次扫一遍 visibleRows（先序遍历），用栈记住当前行的祖先链：
			 *   栈里每个祖先占一列；只要它不是「最后一个子节点」，那一列就要有线。
			 *
			 * @returns {Map<string, { rails: number[], isLast: boolean }>} 按行 id 索引。
			 */
			const treeLines = useMemo(() => {
				// 同一父节点下、最后一个**可见**子节点
				const lastIndexByParent = new Map();
				for (let index = 0; index < visibleRows.length; index += 1) {
					const parentId = visibleRows[index].session.parentId;
					if (parentId !== null) lastIndexByParent.set(parentId, index);
				}
				const lastChildIds = new Set();
				for (const index of lastIndexByParent.values()) {
					lastChildIds.add(visibleRows[index].session.sessionId);
				}

				const out = new Map();
				const stack = [];
				for (const row of visibleRows) {
					// 先弹出「不是本行祖先」的栈顶，剩下的正好是祖先链
					while (stack.length > 0 && stack[stack.length - 1].depth >= row.depth) stack.pop();
					const rails = [];
					for (const ancestor of stack) {
						// 根节点那一列不画线（根本身没有连接符）
						if (ancestor.depth === 0) continue;
						if (!lastChildIds.has(ancestor.sessionId)) rails.push(ancestor.depth);
					}
					out.set(row.session.sessionId, {
						rails,
						isLast: lastChildIds.has(row.session.sessionId),
					});
					stack.push({ depth: row.depth, sessionId: row.session.sessionId });
				}
				return out;
			}, [visibleRows]);


			const filteredRows = useMemo(() => {
				const needle = query.trim().toLowerCase();
				let list = visibleRows;
				if (tab === "confirmed") list = list.filter((row) => row.session.lineageSource !== null);
				if (tab === "pending") list = list.filter((row) => row.session.seedEnd > 0 && row.session.lineageSource === null);
				if (needle !== "") {
					// 搜索用「当前显示的标题」：刚改完名、官方快照还没刷回来时，
					// 也要能用新标题搜到
					list = list.filter((row) => {
						const title = titleOverrides.get(row.session.sessionId) ?? row.session.title ?? "";
						return String(title).toLowerCase().includes(needle);
					});
				}
				return list;
			}, [visibleRows, query, tab, titleOverrides]);

			const toggle = useCallback((sessionId) => {
				setCollapsed((previous) => {
					const next = new Set(previous);
					if (next.has(sessionId)) next.delete(sessionId);
					else next.add(sessionId);
					return next;
				});
			}, []);

			/**
			 * 就地重命名。
			 *
			 * 目标会话的标题可能来自官方快照，也可能来自本地的覆盖值 ——
			 * 两种情况都要兼容：刚改完名、官方还没推快照时再点一次重命名，
			 * 输入框里必须是**新**标题，而不是闪回的旧标题。
			 *
			 * @param {object} session - 会话节点。
			 */
			const beginRename = (session) => {
				setRowMenu(null);
				setRename({
					id: session.sessionId,
					draft: titleOverrides.get(session.sessionId) ?? session.title ?? "",
					busy: false,
					error: null,
				});
			};

			/** 取消重命名（Esc / 点别处）。 */
			const cancelRename = () => setRename(null);

			/** 编辑中：只改草稿，顺手清掉上次的错误提示。 */
			const changeRename = (value) => {
				setRename((previous) =>
					previous === null ? previous : { ...previous, draft: value, error: null },
				);
			};

			/**
			 * 提交重命名。
			 *
			 * 三种「不用发请求」的短路：没在改名、正在保存、没改/空标题。
			 * 其余情况交给 `runtimeActions.rename`（官方 sessions 服务），
			 * 成功后就地收起输入框并把新标题记进覆盖表。
			 *
			 * 失败**不关输入框**：把原因显示在行内，用户可以继续改。
			 * 上一版失败时表现为「弹框消失、什么都没发生」，无从下手。
			 *
			 * @param {object} session - 会话节点。
			 * @returns {Promise<void>} 完成后无返回值。
			 */
			const commitRename = async (session) => {
				if (rename === null || rename.busy === true) return;
				const next = rename.draft.trim();
				const current = titleOverrides.get(session.sessionId) ?? session.title ?? "";
				if (next === "") {
					setRename({ ...rename, error: "标题不能为空" });
					return;
				}
				if (next === current) {
					setRename(null);
					return;
				}
				const api = runtimeActions.rename;
				if (typeof api !== "function") {
					setRename({ ...rename, error: "当前 DSH 版本不支持重命名" });
					return;
				}
				const pending = rename;
				setRename({ ...rename, busy: true, error: null });
				try {
					await api(session, next);
					setTitleOverrides((previous) => {
						const table = new Map(previous);
						table.set(session.sessionId, next);
						return table;
					});
					setRename(null);
					logDebug(`[${PLUGIN_ID}] 已重命名 ${session.sessionId.slice(8, 16)} → ${next}`);
				} catch (error) {
					console.warn(`[${PLUGIN_ID}] 重命名失败`, error);
					setRename({
						...pending,
						busy: false,
						error: String(error?.message ?? error ?? "重命名失败"),
					});
				}
			};

			/**
			 * 行内动作。
			 *
			 * 全部走官方能力，插件不自己改数据：
			 *   - 复制 Session ID 完全本地，任何情况都能用
			 *   - 其余动作尝试走官方服务；服务缺失时只打印提示，不抛错
			 *
			 * 动作实现从窗口级的 `runtimeActions` 取（由 `apply` 注入），
			 * 这样弹框组件不必依赖 `ctx`。
			 */
			const makeActions = (session) => {
				const act = (name) => {
					const fn = runtimeActions[name];
					if (typeof fn !== "function") {
						logDebug(`[${PLUGIN_ID}] 动作「${name}」在当前 DSH 版本不可用`);
						return;
					}
					try {
						const result = fn(session);
						if (result !== null && typeof result?.catch === "function") {
							result.catch((error) => console.warn(`[${PLUGIN_ID}] 动作「${name}」失败`, error));
						}
					} catch (error) {
						console.warn(`[${PLUGIN_ID}] 动作「${name}」失败`, error);
					}
				};
				return {
					// 重命名是就地编辑：只是把这一行切成输入框，不关弹框
					rename: () => beginRename(session),
					fork: () => act("fork"),
					archive: () => act("archive"),
					unarchive: () => act("unarchive"),
					openInApp: () => act("open"),
					copyId: () => {
						// 优先官方 writeClipboard（带降级与权限处理，复制成功有系统反馈）
						try {
							if (writeClipboard !== undefined) {
								void writeClipboard(session.sessionId);
							} else {
								void navigator.clipboard?.writeText(session.sessionId);
							}
							logDebug(`[${PLUGIN_ID}] 已复制 Session ID`);
						} catch (error) {
							console.warn(`[${PLUGIN_ID}] 复制失败`, error);
						}
					},
				};
			};

			const actionsFor = (session) => makeActions(session);

			if (!open) return null;

			const total = rows.length;
			/** 树的最大深度（用于「还有 N 层」提示）。 */
			const deepest = rows.reduce((max, row) => Math.max(max, row.depth), 0);
			const pending = rows.filter((row) => row.session.seedEnd > 0 && row.session.lineageSource === null).length;
			const confirmed = rows.filter((row) => row.session.lineageSource !== null).length;

			/*
			 * 筛选菜单要显示的数量与当前选中项文案。
			 *
			 * 数量按「这个选项下会显示多少条」算，而不是会话总数 ——
			 * 用户点开菜单时最想知道的是「选它之后还剩几行」。
			 */
			const nonArchivedCount = total - archivedCount;
			const filterCounts = {
				hide: nonArchivedCount,
				all: total,
				only: archivedCount,
			};
			const archivedFilterLabel =
				ARCHIVED_FILTERS.find((option) => option.value === archivedFilter)?.label ?? "全部对话";

			const body = h("div", { className: "root" },
				// 官方 SegmentedTabs：等宽、滑动指示器、左右方向键切换
				SegmentedTabs !== undefined
					? h("div", { className: "dtabs-official", style: { margin: "12px 16px 0" } },
						h(SegmentedTabs, {
							label: "分支视图",
							value: tab,
							
							items: [
								{ id: "dsb-tab-all", value: "all", label: `全部 ${total}` },
								{ id: "dsb-tab-confirmed", value: "confirmed", label: `已确认 ${confirmed}` },
								{ id: "dsb-tab-pending", value: "pending", label: `待补血缘 ${pending}` },
							],
							/*
							 * 归档不再是 Tab —— 它变成了搜索框右边的「筛选」菜单
							 * （三态：隐藏已归档 / 全部对话 / 仅显示已归档）。
							 * Tab 表示「视图维度」，归档只是过滤条件，两者正交。
							 */
							onChange: (value) => changeTab(value),
						}),
					)
					: h("div", { className: "dtabs" },
						h("button", { type: "button", className: tab === "all" ? "on" : "", onClick: () => changeTab("all") }, "全部 ", h("span", { className: "n" }, String(total))),
						h("button", { type: "button", className: tab === "confirmed" ? "on" : "", onClick: () => changeTab("confirmed") }, "已确认 ", h("span", { className: "n" }, String(confirmed))),
						h("button", { type: "button", className: tab === "pending" ? "on" : "", onClick: () => changeTab("pending") }, "待补血缘 ", h("span", { className: "n" }, String(pending))),
					),
				h("div", { className: "dtools" },
					// 搜索框：加了右侧两个按钮后自适应变窄（flex:1）
					h("div", { className: "search" },
						h(Icon.search),
						h("input", {
							value: query,
							placeholder: "搜索分支…",
							onChange: (event) => setQuery(event.target.value),
						}),
					),
					h("button", {
						type: "button",
						className: "btn",
						title: collapsed.size > 0 ? "展开全部" : "折叠全部",
						onClick: () => {
							if (collapsed.size > 0) {
								setCollapsed(new Set());
								return;
							}
							setCollapsed(new Set(rows.filter((row) => (childCounts.get(row.session.sessionId) ?? 0) > 0).map((row) => row.session.sessionId)));
						},
					}, collapsed.size > 0 ? h(Icon.expand) : h(Icon.collapse)),
					/*
					 * 筛选按钮（最右侧）。
					 *
					 * 视觉上借官方侧栏「筛选会话」的语义：平时是中性灰，
					 * 一旦过滤条件**不是默认的全显**，按钮就点亮（.on）并带一个小圆点，
					 * 让人一眼看出「列表被过滤过，不是没数据」。
					 */
					h("button", {
						type: "button",
						className: `btn${archivedFilter !== "all" ? " on" : ""}`,
						title: `筛选会话：${archivedFilterLabel}`,
						"aria-label": "筛选会话",
						"aria-expanded": filterAnchor !== null ? "true" : "false",
						onClick: (event) => {
							event.preventDefault();
							event.stopPropagation();
							const box = event.currentTarget.getBoundingClientRect();
							// 快照成普通对象：DOMRect 是活对象，存进 state 会随滚动漂移
							setFilterAnchor(filterAnchor !== null ? null : {
								left: box.left,
								top: box.top,
								right: box.right,
								bottom: box.bottom,
								width: box.width,
								height: box.height,
							});
						},
					},
						h(Icon.filter),
						archivedFilter !== "all" ? h("i", { className: "fdot" }) : null,
					),
				),
				h("div", { className: "tree" },
					total === 0 ? h("div", { className: "empty" }, "这个工作区还没有分叉的会话。") : null,
					total > 0 && filteredRows.length === 0
						? h("div", { className: "empty" },
							// 先在搜索无结果 → 再按筛选状态给不同提示，避免误导
							query.trim() !== ""
								? "没有匹配的分支。"
								: archivedFilter === "only"
									? "这个工作区没有已归档的会话。"
									: archivedFilter === "hide" && archivedCount > 0
										? "全部会话都已归档，从右侧筛选里切到「全部对话」看看。"
										: "没有匹配的分支。") : null,
					filteredRows.map((row) =>
						h(BranchRow, {
							key: row.session.sessionId,
							session: row.session,
							depth: row.depth,
							isRoot: row.session.parentId === null,
							// 竖线列与「是否最后一个子节点」：决定拐角画 └ 还是 ├
							rails: (treeLines.get(row.session.sessionId) ?? {}).rails ?? [],
							isLast: (treeLines.get(row.session.sessionId) ?? {}).isLast === true,
							selected: selected === row.session.sessionId,
							// 「你现在正在看的那个对话」——由主视图引用计数判定，
							// 与用户在本弹框里点选的 selected 是两回事，两者可同时成立。
							isCurrent: currentSessionId === row.session.sessionId,
							// 轮数：宿主算出的优先（覆盖全部会话），投影值兜底
							turns: turnsOf(row.session),
							// 创建时间：官方摘要没有这个字段，取宿主从日志头读出的值
							createdAt: createdAtOf(row.session),
							// 刚改完名、官方快照还没刷回来时的本地标题
							titleOverride: titleOverrides.get(row.session.sessionId),
							renaming: rename !== null && rename.id === row.session.sessionId,
							renameDraft: rename !== null && rename.id === row.session.sessionId ? rename.draft : "",
							renameBusy: rename !== null && rename.id === row.session.sessionId && rename.busy === true,
							renameError: rename !== null && rename.id === row.session.sessionId ? rename.error : null,
							onRenameChange: changeRename,
							onRenameCommit: () => { void commitRename(row.session); },
							onRenameCancel: cancelRename,
							onSelect: setSelected,
							onToggle: toggle,
							expanded: !collapsed.has(row.session.sessionId),
							childCount: childCounts.get(row.session.sessionId) ?? 0,
							actions: actionsFor,
							onClose,
							menuOpen: rowMenu !== null && rowMenu.sessionId === row.session.sessionId,
							onRequestMenu: (session, acts, rect) => setRowMenu({ sessionId: session.sessionId, acts, rect, session }),
						}),
					),
					// 「还有 N 层」提示：这是整棵树的汇总行，不属于任何层级，所以不缩进
					deepest > CAP
						? h("div", {
							className: "fold",
							onClick: () => setCollapsed(new Set()),
							title: `展开全部 ${deepest + 1} 层`,
						},
							h("span", { className: "chev" }, h(Icon.chevron)),
							h("span", null, `还有 ${deepest - CAP} 层（L${CAP + 1} – L${deepest}）`),
							h("span", { className: "more" }, "展开 ›"),
						)
						: null,
				),
				rowMenu !== null
					? h(RowMenu, {
						anchor: rowMenu.rect,
						actions: rowMenu.acts,
						session: rowMenu.session,
						onClose: () => setRowMenu(null),
					})
					: null,
				// 筛选菜单：与行内菜单同理，渲染在 .tree 之外（不被滚动容器裁剪）
				filterAnchor !== null
					? h(FilterMenu, {
						anchor: filterAnchor,
						value: archivedFilter,
						counts: filterCounts,
						onChange: changeArchivedFilter,
						onClose: () => setFilterAnchor(null),
					})
					: null,
				/*
				 * 「删除会话」的确认不在这里做：
				 * 它已改成右键菜单里的两步确认（第一次点变成红字「确认删除」，
				 * 第二次才真的删，见 RowMenu）。这样不需要在弹框上再叠一个模态，
				 * 也就不会出现「模态抢焦点」那一类问题。
				 */
				h("div", { className: "dfoot" },
					h("span", { className: "fhint" },
						h("span", { className: "lg" }, h("i", { className: "a" }), "官方血缘"),
						h("span", { className: "lg" }, h("i", { className: "b" }), "本地记录"),
						h("span", { style: { color: "#BFC4C9" } }, "·"),
						h("span", null, `${total} 个会话 · 最深 ${Math.max(0, ...rows.map((row) => row.depth))} 层`),
						h("span", { style: { color: "#BFC4C9" } }, "·"),
						h("span", null, "单击选中 · 双击切换 · 右键更多"),
						// 过滤生效时把状态摆出来：否则用户会以为「会话丢了」
						archivedFilter !== "all"
							? h("span", { style: { color: "#65589A" } }, `· 筛选：${archivedFilterLabel}`)
							: null,
					),
					h("div", { className: "fbtns" },
						h("button", {
							type: "button",
							className: "b",
							onClick: () => setCollapsed(new Set()),
						}, "展开全部"),
						h("button", {
							type: "button",
							className: "b pri",
							onClick: () => {
								// 新建分支 = 对当前选中的会话执行 fork
								const target = selected !== null ? rows.find((row) => row.session.sessionId === selected) : rows[0];
								if (target !== undefined) actionsFor(target.session).fork();
							},
						}, h(Icon.plus), "新建分支"),
					),
				),
			);

			// 官方 Modal 可用就用它（自带焦点陷阱 / Esc / 遮罩模糊）
			// 用 headless：官方 dialog 有自己的 max-width，会把 720px 的树压窄；
			// headless 只留遮罩 + 焦点管理，宽高由我们自己的 .dsb-root 决定。
			if (Modal !== undefined) {
				return h(Modal, {
					open,
					onClose,
					title: "分支管理",
					closeLabel: "关闭",
					headless: true,
				}, h("div", {
					className: "dsb-sheet",
					onClick: (event) => {
						// 点遮罩关闭；点弹框内部不关
						if (event.target === event.currentTarget) onClose();
					},
				}, h("div", {
					className: "dsb-panel",
					/*
					 * 宽度由状态驱动，覆盖 CSS 里写死的 720px。
					 * maxWidth 仍受视口约束，避免小屏幕上超宽。
					 */
					style: { width: `${panelWidth}px`, maxWidth: "calc(100vw - 40px)" },
					onClick: (event) => event.stopPropagation(),
				},
					/*
					 * 右缘拖拽手柄。放在最前面，避免被后面的内容盖住；
					 * 绝对定位在右边缘外侧 3px，视觉上透明，hover 才显色。
					 */
					h("div", {
						className: "dsb-resize",
						role: "separator",
						"aria-label": "拖动调整宽度",
						title: "拖动调整宽度",
						onPointerDown: beginResizePanel,
					}),
					h("div", { className: "dhead" },
						h("div", { className: "lock" },
							h("h1", null, "分支管理"),
							h("div", { className: "path" },
								h(Icon.folder),
								workspaceTitle !== ""
									? `${workspaceTitle}${rootTitle !== "" ? ` / ${rootTitle}` : ""}`
									: "",
							),
						),
						h("button", {
							type: "button",
							className: "x",
							"aria-label": "关闭",
							onClick: onClose,
						}, h(Icon.close)),
					),
					body,
				)));
			}

			// 降级：自绘遮罩
			return h("div", {
				style: { position: "fixed", inset: 0, zIndex: 2147483000, display: "grid", placeItems: "center", background: "rgba(31,35,40,.26)" },
				onClick: onClose,
			}, h("div", {
				style: { background: "#fff", borderRadius: 12, padding: 16, maxHeight: "86vh", overflow: "auto" },
				onClick: (event) => event.stopPropagation(),
			}, body));
		}

		// ───────────────────────────── 插件入口
		/**
		 * 浏览器半边主体。
		 * @param {import("@deepseek-ai/cordis").Context} ctx - 客户端上下文。
		 */
		function apply(ctx) {
			ensureStyle();

			// ── 填充行内动作表 ──
			// 用 safeGet：Cordis 里 ctx.get 对未 inject 的服务会直接抛，不能裸调
			const safeGet = (name) => {
				try {
					return ctx.get?.(name) ?? undefined;
				} catch {
					return undefined;
				}
			};

			const sessionsSvc = safeGet("sessions");

			/**
			 * 点侧栏里那个会话行。
			 *
			 * 为什么不自己调 API：`openSession` 挂在 `uiWorkspace` 这个插件内部实例上，
			 * 外部服务（`workspaces` / `sessions`）都拿不到。而侧栏每一行都是
			 * `[data-row-key="session:<id>"]`，直接点它就能**原样复用**侧栏的
			 * 切换逻辑——高亮、面包屑、路由、连接重置，全都和手动点击一致。
			 *
			 * @param {string} sessionId - 目标会话。
			 * @returns {boolean} 是否找到并点击了对应行。
			 */
			const clickSidebarSession = (sessionId) => {
				if (typeof document === "undefined") return false;

				// ① 精确匹配
				let row = document.querySelector(`[data-row-key="session:${cssEscape(sessionId)}"]`);

				// ② 侧栏会把久未活动的会话收进「展开其余 N 个会话」。
				//    这个按钮没有 data-row-key（那只是动画用的 key），
				//    所以按文案找：sessions.expand = 「展开其余 {n} 个会话」。
				if (row === null) {
					let expandedAny = false;
					for (const node of document.querySelectorAll("button, [role=button], [class*=more], [class*=More]")) {
						const text = (node.textContent ?? "").trim();
						if (!/展开其余|还有\s*\d+\s*个|展开更多/.test(text)) continue;
						try {
							node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
							expandedAny = true;
						} catch {
							// 单个按钮点不动就跳过
						}
					}
					if (expandedAny) {
						// 展开后 React 要重新渲染一帧，用同步查询再取一次
						row = document.querySelector(`[data-row-key="session:${cssEscape(sessionId)}"]`);
					}
				}

				if (row === null) {
					logDebug(`[${PLUGIN_ID}] 侧栏里找不到 ${sessionId.slice(8, 16)} 的行（可能已归档或在其它工作区）`);
					return false;
				}

				// ③ 用完整指针事件序列点击：React 18 的 onPointerDown/onClick 都要走到
				const rect = row.getBoundingClientRect();
				const base = {
					bubbles: true,
					cancelable: true,
					view: window,
					clientX: rect.left + rect.width / 2,
					clientY: rect.top + rect.height / 2,
				};
				const reactProps = Object.keys(row).find((key) => key.startsWith("__reactProps"));
				logDebug(`[${PLUGIN_ID}] 找到侧栏行，React props 键=${reactProps ?? "无"}，onClick=${typeof row[reactProps ?? ""]?.onClick}`);

				for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
					const Ctor = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
					row.dispatchEvent(new Ctor(type, { ...base, ...(type.startsWith("pointer") ? { pointerId: 1, isPrimary: true } : {}) }));
				}

				// 兜底：如果 React 事件没接住（合成事件系统要求特定时序），
				// 直接调 React 内部 props 上的 onClick
				const propsHost = row[reactProps ?? ""];
				if (propsHost !== null && typeof propsHost?.onClick === "function") {
					try {
						propsHost.onClick({ currentTarget: row, target: row, preventDefault() {}, stopPropagation() {} });
						logDebug(`[${PLUGIN_ID}] 已直接调用 React onClick`);
					} catch (error) {
						console.warn(`[${PLUGIN_ID}] 直接调用 onClick 失败`, error);
					}
				}
				return true;
			};

			/**
			 * CSS.escape 的安全包装：老环境没有就手工转义。
			 * @param {string} value - 待转义的选择器片段。
			 * @returns {string} 可安全嵌入 CSS 选择器的字符串。
			 */
			function cssEscape(value) {
				if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
				return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
			}

			/**
			 * 等新会话的行渲染出来后切过去 —— **不关闭分支弹框**。
			 *
			 * 只点侧栏行（走官方完整路径：选中态、视图缓存、reveal 都由它保证）；
			 * 找不到就放弃，不退回 `openSession`（会撞引用释放崩溃）。
			 *
			 * @param {string} sessionId - 新 fork 出来的会话 id。
			 */
			function revealSessionWhenReady(sessionId) {
				if (typeof sessionId !== "string" || sessionId === "") return;
				if (typeof window === "undefined") return;

				const POLL_INTERVAL_MS = 120;
				const GIVE_UP_MS = 2500;
				const startedAt = Date.now();

				const fail = (reason) => {
					console.warn(
						`[${PLUGIN_ID}] 新分支 ${sessionId.slice(8, 16)} 没能自动切过去：${reason}` +
							`（分支本身已创建，可以在树里双击打开）`,
					);
				};

				const attempt = () => {
					if (clickSidebarSession(sessionId)) {
						logDebug(`[${PLUGIN_ID}] 已切换到新分支 ${sessionId.slice(8, 16)}（侧栏行）`);
						return;
					}
					if (Date.now() - startedAt < GIVE_UP_MS) {
						window.setTimeout(attempt, POLL_INTERVAL_MS);
						return;
					}
					/*
					 * 超时后不调 `uiWorkspace.openSession`：它会抛
					 * Session reference "..." is released（绕过侧栏视图缓存同步）。
					 * 分支已创建、血缘已记录，用户关弹框后双击那一行即可。
					 */
					fail("侧栏行未在 2.5s 内出现（跳过 openSession 兜底，避免会话视图崩溃）");
				};

				// 先等一帧，让侧栏拿到新快照再开始找行
				window.setTimeout(attempt, 60);
			}

			Object.assign(runtimeActions, {
				/*
				 * 重命名会话。
				 *
				 * ⚠️ 上一版的做法是「关掉本弹框 → 等 60ms → 双击侧栏那一行」，
				 * 借官方行的 `onDoubleClick` 弹出官方重命名对话框。两个硬伤：
				 *   1. 侧栏那一行在已归档 / 未展开 / 其它工作区时**根本不存在**，
				 *      于是用户看到「弹框一关，什么都没发生」（就是他报的那个现象）；
				 *   2. 就算弹出来，官方对话框是宿主自己的模态，与本弹框的模态层叠加，
				 *      键盘与焦点归属不稳定。
				 *
				 * 现在走官方**正向 API** —— 与官方 `SessionRenameDialog` 内部实现完全一致
				 * （源码 `dsh-client-ui-workspace/lib/client.js`，`renameSession`）：
				 *
				 *     sessions.using(sessionId, { source: "workspaceOperation" },
				 *                    (reference) => reference.binding.session.rename(title))
				 *
				 * 不碰 DOM、不用关弹框；成功后宿主推快照，标题自己就变了。
				 *
				 * @param {object} session - 会话节点。
				 * @param {string} title - 新标题（非空）。
				 * @returns {Promise<boolean>} 是否成功；失败抛错，由调用方显示原因。
				 */
				rename: async (session, title) => {
					const next = String(title ?? "").trim();
					if (next === "") throw new Error("标题不能为空");

					// ① 官方 sessions 服务（首选路径）
					const using = sessionsSvc?.using;
					if (typeof using === "function") {
						const result = await using.call(
							sessionsSvc,
							session.sessionId,
							{ source: "workspaceOperation" },
							(reference) => reference?.binding?.session?.rename(next),
						);
						if (result !== null && typeof result === "object" && result.ok === false) {
							throw new Error(result?.error?.message ?? "重命名被拒绝");
						}
						return true;
					}

					// ② uiWorkspace 上的同名方法（不同版本可能有，也可能没有）
					const service = safeGet("uiWorkspace");
					const renameFn = service?.renameSession;
					if (typeof renameFn === "function") {
						await renameFn.call(service, session.sessionId, next);
						return true;
					}

					// ③ 都没有：把 sessions 服务的方法名打出来，便于定位版本差异
					const keys =
						sessionsSvc === undefined || sessionsSvc === null
							? "服务不可用"
							: Object.keys(sessionsSvc).join(",");
					throw new Error(`当前 DSH 版本没有重命名 API（sessions：${keys}）`);
				},
				// 切换对话。
				//
				// 优先点侧栏那一行：那是侧栏自己的完整路径，会同时更新
				// 选中态、会话视图缓存、滚动 reveal，时序由侧栏自己保证。
				// 直接调 uiWorkspace.openSession 虽然也能切，但它绕过了
				// 视图缓存同步，容易撞上 "Session reference ... is released"。
				open: (session) => {
					if (session.archived) {
						logDebug(`[${PLUGIN_ID}] 已归档会话不切换`);
						return;
					}
					if (clickSidebarSession(session.sessionId)) {
						logDebug(`[${PLUGIN_ID}] 已切换对话 ${session.sessionId.slice(8, 16)}（侧栏行）`);
						return;
					}
					// 侧栏没渲染这一行（归档/别的工作区）才用服务兜底
					const service = safeGet("uiWorkspace");
					const openFn = service?.openSession;
					if (typeof openFn === "function") {
						openFn.call(service, session.sessionId);
						logDebug(`[${PLUGIN_ID}] 已切换对话 ${session.sessionId.slice(8, 16)}（openSession）`);
						return;
					}
					console.warn(`[${PLUGIN_ID}] 无法切换对话：侧栏行与服务都不可用`);
				},
				// 以下动作全部走 uiWorkspace（源码里 UiWorkspaceService 同时持有
				// workspaces / sessions 两个控制器，公开方法都在它身上）
				/*
				 * 分叉会话。
				 *
				 * 官方签名：`forkSession(parentId, onCreated, options)`。
				 * `onCreated(childId)` 是**唯一**能拿到子会话 id 的时刻（fork 是异步的，
				 * 返回值是 promise，不携带 id）。所以记录血缘必须写在回调里，
				 * 而不是 await 之后 —— await 之后拿不到 childId。
				 *
				 * 回调里做三件事，**全程不关弹框**：
				 *   1. 记录血缘（本地存档，供下次打开时还原父子关系）；
				 *   2. 等侧栏/快照里出现这一行后切过去 —— 切完「当前」标记就移到新分支，
				 *      而弹框一直开着，用户能直接看到新行出现、样式随之变化；
				 *   3. 什么都不用关 —— 树会自己多出这一行（数据来自会话快照）。
				 *
				 * 上一版在这里调了 `requestCloseDialog()`，用户抱怨「分叉一下弹框就没了」。
				 * 关弹框原本是为了避开 openSession 与卸载撞出的引用释放竞态，
				 * 现已改为「弹框保持挂载 + 只切会话」，前提不再成立（详见
				 * revealSessionWhenReady 的注释）。
				 */
				fork: (session) => {
					const service = safeGet("uiWorkspace");
					const forkFn = service?.forkSession;
					if (typeof forkFn !== "function") {
						console.warn(`[${PLUGIN_ID}] 分叉失败：uiWorkspace.forkSession 不可用`);
						return;
					}
					return forkFn.call(service, session.sessionId, (childId) => {
						try {
							recordLineage(childId, session.sessionId);
						} catch (error) {
							console.warn(`[${PLUGIN_ID}] 记录 fork 血缘出错`, error);
						}
						// 等新行出现后：展开祖先链、选中它、滚到眼前（弹框不关）
						requestDialogReveal(childId);
						// 只把主对话区切到新分支，弹框保持打开
						revealSessionWhenReady(childId);
					});
				},
				archive: (session) => {
					const service = safeGet("uiWorkspace");
					const archiveFn = service?.archiveSession;
					if (typeof archiveFn === "function") return archiveFn.call(service, session.sessionId);
					console.warn(`[${PLUGIN_ID}] 归档失败：uiWorkspace.archiveSession 不可用`);
				},
				/*
				 * 取消归档（还原）。
				 *
				 * 官方名字是 `unarchiveSession`，与 `archiveSession` 成对挂在
				 * uiWorkspace 服务上（底层转发到 workspaces.unarchiveSession）。
				 *
				 * ⚠️ 之前插件没有实现这个动作，所以「已归档的会话」在弹框里
				 * 只能看、不能还原 —— 用户报的「已归档会话无法还原」就是这个。
				 */
				unarchive: (session) => {
					const service = safeGet("uiWorkspace");
					const unarchiveFn = service?.unarchiveSession;
					if (typeof unarchiveFn === "function") return unarchiveFn.call(service, session.sessionId);
					console.warn(`[${PLUGIN_ID}] 取消归档失败：uiWorkspace.unarchiveSession 不可用`);
				},
				/*
				 * 删除会话：本弹框**不提供**（用户明确要求）。
				 * 侧栏的「删除会话」由插件 deepseek-harness-zh_pro 提供
				 * （POST /dsh-zh/api/session.delete，移入系统回收站），
				 * 这里不再重复一套入口，避免误点。
				 */
			});
			logDebug(
				`[${PLUGIN_ID}] 动作可用性：` +
					Object.entries(runtimeActions)
						.map(([name, fn]) => `${name}=${typeof fn === "function" ? "✓" : "✗"}`)
						.join(" "),
			);

			/**
			 * 从行元素里取 cwd / workspaceId。
			 * @param {HTMLElement} row - workspace 行。
			 * @returns {{ cwd?: string, workspaceId?: string }} 定位信息。
			 */
			const readRow = (row) => {
				const key = row.getAttribute("data-row-key") ?? "";
				// 官方只把 workspaceId 写进 data-row-key；路径不在 DOM 上，
				// 所以交给宿主用 workspaceId 反查 storages/workspace.json
				const workspaceId = key.startsWith(ROW_PREFIX) ? key.slice(ROW_PREFIX.length) : undefined;
				return { workspaceId };
			};

			/**
			 * 弹框的当前目标。由行按钮写入，由注册在 shell.overlay 的组件读取。
			 * 不用 createRoot/createPortal：client module 的模块表里没有 react-dom，
			 * 弹框必须交给宿主渲染（官方 RenameDialog / ArchiveConfirm 也是这么做的）。
			 * @type {{ workspaceId?: string, title?: string } | null}
			 */
			let target = null;
			const listeners = new Set();

			/** 通知所有订阅者刷新（宿主里的 overlay 组件订阅它）。 */
			const notify = () => {
				for (const listener of [...listeners]) listener();
			};

			/**
			 * 打开弹框：记录目标并触发重渲染。
			 * @param {HTMLElement} row - 触发的 workspace 行。
			 */
			const openDialog = (row) => {
				const { workspaceId } = readRow(row);
				const titleNode = row.querySelector("[class*=projectText] [class*=title], [class*=title]");
				target = {
					workspaceId,
					title: titleNode?.textContent?.trim() ?? "",
					// 路径来自 workspaces 快照（workspaceId → path），不是 DOM
					cwd: workspacePathOf(workspaceId),
				};
				notify();
			};

			/**
			 * 用 workspaceId 查工作区绝对路径。
			 *
			 * `data-row-key` 只给 `workspace:<id>`，路径不在 DOM 上；
			 * 路径来自 `useWorkspaces` 快照（经 SessionFeedBridge 一起桥接过来）。
			 *
			 * @param {string | undefined} workspaceId - 工作区 id。
			 * @returns {string | undefined} 绝对路径；查不到时 undefined（弹框展示全部）。
			 */
			function workspacePathOf(workspaceId) {
				if (typeof workspaceId !== "string") return undefined;
				for (const item of feedWorkspaces) {
					if (item?.workspaceId === workspaceId && typeof item.path === "string") return item.path;
					if (item?.id === workspaceId && typeof item.path === "string") return item.path;
				}
				return undefined;
			}

			/** 关闭弹框。 */
			const closeDialog = () => {
				target = null;
				notify();
			};

			/**
			 * 订阅弹框状态，供 overlay 组件用。
			 * @returns {{ get: () => any, subscribe: (fn: () => void) => () => void }} 只读句柄。
			 */
			const dialogStore = {
				get: () => target,
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			};

			/**
			 * 在 workspace 行尾补一个「分支」按钮。
			 * 类名复用旁边官方按钮，尺寸与 hover 全部继承。
			 * @param {HTMLElement} row - workspace 行。
			 */
			const decorate = (row) => {
				if (row.querySelector("[data-dsb-entry]") !== null) return;
				const actions = row.querySelector("[class*=rowActions], [class*=actions]");
				if (actions === null) return;

				const button = document.createElement("button");
				button.type = "button";
				button.className = "dsb-btn";
				button.setAttribute("data-dsb-entry", "");
				button.setAttribute("aria-label", "分支管理");
				button.title = "分支管理";
				button.innerHTML =
					'<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">' +
					'<circle cx="4.5" cy="4" r="1.7"/><circle cx="4.5" cy="12" r="1.7"/><circle cx="11.5" cy="7" r="1.7"/>' +
					'<path d="M4.5 5.7v4.6M4.5 8.5h4.3a1.2 1.2 0 001.2-1.2"/></svg>';

				/*
				 * 不再借用官方按钮的 className。
				 *
				 * 原写法是 `button.className = `${sibling.className} dsb-btn``，
				 * 目的是让尺寸/hover 与官方按钮一致。但实际有两个问题：
				 *
				 *   1. 官方样式没借到（动作区结构变了、或这行暂时没有兄弟按钮）时，
				 *      按钮退回浏览器默认外观 —— 一圈灰色边框，就是用户报的「外边有框」；
				 *   2. 借到了也未必合适：官方那个类是给「⋯」和「+」设计的，
				 *      叠加我们的图标后间距/尺寸会打架。
				 *
				 * 现在 `.dsb-btn` 自带完整的视觉（无边框、透明底、20×20、hover 底色），
				 * 与侧栏其他图标按钮一致，不依赖任何外部类名。
				 */

				button.addEventListener("click", (event) => {
					event.preventDefault();
					event.stopPropagation();
					try {
						openDialog(row);
						logDebug(`[${PLUGIN_ID}] 已打开弹框 workspaceId=${readRow(row).workspaceId ?? "?"}`);
					} catch (error) {
						console.error(`[${PLUGIN_ID}] 打开弹框失败`, error);
					}
				});
				actions.appendChild(button);
			};

			/** 扫描并补齐按钮。 */
			const scan = () => {
				for (const row of document.querySelectorAll(`[data-row-key^="${ROW_PREFIX}"]`)) {
					decorate(row);
				}
			};

			// ── 弹框交给宿主渲染：注册到 shell.overlay（与官方 RenameDialog 同位置）──
			/**
			 * 错误边界：把弹框内部的渲染异常关在弹框里。
			 *
			 * 为什么必须有：弹框注册在 `shell.overlay`，如果它的 render 抛异常，
			 * React 会把整棵 overlay 子树卸载 → 宿主重新挂载 → 再次渲染 →
			 * 再次抛异常，形成「Uncaught 无限循环 + 页面卡死」。
			 * 用户报的第二个现象（点「更多」后大量循环报错）正是这个形态。
			 *
			 * 有了边界，异常只让弹框显示一行错误信息，页面其余部分继续可用；
			 * 控制台也只留一条带 stack 的日志，而不是无尽的空白 `Uncaught`。
			 */
			class DialogBoundary extends React.Component {
				constructor(props) {
					super(props);
					this.state = { error: null };
				}

				static getDerivedStateFromError(error) {
					return { error };
				}

				componentDidCatch(error, info) {
					// 带完整 stack：浏览器里那条 `Uncaught` 是空的，看不出抛在哪，
					// 这条日志就是为了补上这个信息。
					console.error(`[${PLUGIN_ID}] 弹框渲染失败`, error, info?.componentStack);
				}

				render() {
					const { error } = this.state;
					if (error !== null && error !== undefined) {
						const message = typeof error?.message === "string" && error.message !== "" ? error.message : String(error);
						return h("div", {
							style: {
								position: "fixed", left: 16, bottom: 16,
								zIndex: 2147483000, maxWidth: 440,
								padding: "10px 12px", borderRadius: 8,
								background: "#FFF4F2", border: "1px solid #F0C8C2",
								color: "#8A2B22", font: "12px/18px ui-sans-serif,system-ui",
								boxShadow: "0 8px 24px -8px rgba(16,24,40,.2)",
							},
						},
							h("strong", null, "分支管理弹框渲染失败"),
							h("div", { style: { marginTop: 4, wordBreak: "break-word" } }, message),
							h("button", {
								type: "button",
								style: { marginTop: 8, padding: "2px 8px", cursor: "pointer" },
								onClick: () => this.setState({ error: null }),
							}, "重试"),
						);
					}
					return this.props.children;
				}
			}

			const DialogHost = (props) => {
				const [snapshot, setSnapshot] = React.useState(() => dialogStore.get());
				// 注意：清理函数必须返回 undefined 或函数，不能是 listeners.delete 的布尔返回值
				React.useEffect(() => {
					const unsubscribe = dialogStore.subscribe(() => setSnapshot(dialogStore.get()));
					return () => { unsubscribe(); };
				}, []);
				// 会话列表来自 sidebar.workspaces slot 的 useSessions，经 sessionFeed 中转；
				// shell.overlay 自己不带任何会话数据（实测 props 为空）
				const rawSessions = useFeedSessions(props);
				if (snapshot === null) return null;
				// key 绑 workspaceId：换工作区时整框重建，避免残留 rowMenu / collapsed
				// 这些状态指向另一批会话。
				return h(DialogBoundary, { key: snapshot.workspaceId ?? "none" },
					h(BranchDialog, {
						open: true,
						onClose: closeDialog,
						rawSessions,
						workspaceId: snapshot.workspaceId,
						workspaceCwd: snapshot.cwd,
						workspaceTitle: snapshot.title,
					}),
				);
			};

			// ── 会话数据中转 ──
			// `sidebar.workspaces` 是 kind: "single" 且已被官方 WorkspaceBrowser 占用，
			// 注册它会**替换整个侧栏工作区区域**（踩过这个坑：侧栏会变空白）。
			// 改用 `sidebar.footer.action`：kind: "list"，不替换任何东西，
			// 而且 standardProps 里同样带 useSessions，能读到会话快照。
			ctx.slots.inject("sidebar.footer.action", () =>
				ctx.slots.register(
					{
						name: "sidebar.footer.action",
						id: "session-branch-feed",
						order: 9000,
					},
					SessionFeedBridge,
				),
			);

			// ── fork 记录钩子 ──
			/*
			 * 为什么挂 `sessions.fork` 而不是 `uiWorkspace.forkSession`：
			 * 对话页「在新对话中分支」按钮走的是
			 *   ctx.sessions.fork({ sessionId, atSeq, increaseTitle, onCreated })
			 * 完全绕过 uiWorkspace.forkSession（那是侧栏菜单的另一条路径）。
			 *
			 * 为什么必须先解 Proxy：Service 构造器给每个实例打了 tracker，
			 * ctx.get() 因此返回 Proxy；对 Proxy 赋值只写进 shadow 层，
			 * 官方原实例不受影响（"日志说挂上了、实际拦不到"的根因）。
			 * Proxy 的 get 对 Symbol.for("cordis.original") 特判返回原对象。
			 */
			ctx.effect(() => {
				/** Cordis 原对象 symbol（Proxy 的 get 对它特判返回 target）。 */
				const CORDIS_ORIGINAL = Symbol.for("cordis.original");

				/** 从 ctx.get 的结果里取出可安全改写的原实例。 */
				const unwrap = (service) => {
					if (service === null || typeof service !== "object") return service;
					try {
						const origin = service[CORDIS_ORIGINAL];
						if (origin !== undefined && origin !== null) return origin;
					} catch {
						// Proxy 不该抛，但不冒这个险
					}
					return service;
				};

				/** 已包装的服务与原方法（卸载时还原）。 */
				let hooked = null;
				let hookedOriginal = null;

				/**
				 * 给 sessions 服务挂 fork 记录。
				 *
				 * 只包 onCreated 回调，**返回值原样透出**：官方调用方是
				 *   ctx.sessions.fork({...}).then(childId => uiWorkspace.openSession(childId))
				 * 多包一层 then 会把 openSession 推迟一个微任务，
				 * 撞上会话引用释放 → "Session reference ... is released"。
				 *
				 * @param {unknown} raw - ctx.get("sessions") 的返回值（可能是 Proxy）。
				 * @returns {boolean} 是否已挂上。
				 */
				const tryHook = (raw) => {
					const service = unwrap(raw);
					if (service === null || typeof service !== "object") return false;
					if (typeof service.fork !== "function") return false;
					if (service.__dsbForkHooked === true) {
						hooked = service;
						return true;
					}
					const original = service.fork;
					service.fork = function forkWithLineage(opts) {
						const parentId = typeof opts?.sessionId === "string" ? opts.sessionId : null;
						const userOnCreated = opts?.onCreated;
						const wrapped =
							typeof userOnCreated === "function"
								? {
										...opts,
										onCreated: (childId, ...rest) => {
											try {
												recordLineage(childId, parentId);
											} catch (error) {
												console.warn(`[${PLUGIN_ID}] 记录 fork 血缘出错`, error);
											}
											return userOnCreated(childId, ...rest);
										},
									}
								: {
										...opts,
										onCreated: (childId) => {
											try {
												recordLineage(childId, parentId);
											} catch (error) {
												console.warn(`[${PLUGIN_ID}] 记录 fork 血缘出错`, error);
											}
										},
									};
						// 原样返回，不改时序
						return original.call(service, wrapped);
					};
					service.__dsbForkHooked = true;
					hooked = service;
					hookedOriginal = original;
					logDebug(`[${PLUGIN_ID}] fork 血缘钩子已挂上（sessions.fork）`);
					return true;
				};

				/** 探测：sessions 是首选，其余只作兼容兜底。 */
				const probe = () => {
					for (const name of ["sessions", "session"]) {
						if (tryHook(safeGet(name))) return true;
					}
					return false;
				};

				/** 卸载：还原原方法。 */
				const cleanup = () => {
					if (hooked !== null && hookedOriginal !== null) {
						hooked.fork = hookedOriginal;
						delete hooked.__dsbForkHooked;
					}
					hooked = null;
					hookedOriginal = null;
				};

				if (probe()) return cleanup;

				/*
				 * 服务尚未就绪：优先用 ctx.inject 等它出现，同时轮询兜底。
				 * 原版「取不到就永远放弃」是它从未生效的一半原因。
				 */
				let disposed = false;
				let timer = null;
				const startPolling = () => {
					let tries = 0;
					timer = window.setInterval(() => {
						if (disposed) return;
						tries += 1;
						if (probe()) {
							window.clearInterval(timer);
							timer = null;
							return;
						}
						if (tries >= 100) {
							window.clearInterval(timer);
							timer = null;
							console.warn(`[${PLUGIN_ID}] 等待 20s 仍未拿到 sessions.fork，fork 血缘退回事后扫描`);
						}
					}, 200);
				};

				if (typeof ctx.inject === "function") {
					try {
						ctx.inject(["sessions"], () => {
							if (disposed) return;
							if (!probe() && timer === null && !disposed) startPolling();
						});
						if (timer === null && !disposed) startPolling();
					} catch {
						startPolling();
					}
				} else {
					startPolling();
				}

				return () => {
					disposed = true;
					if (timer !== null) {
						window.clearInterval(timer);
						timer = null;
					}
					cleanup();
				};
			}, "session-branch: fork lineage recorder");

			ctx.slots.inject("shell.overlay", () =>
				ctx.slots.register(
					{
						name: "shell.overlay",
						id: "session-branch-dialog",
						order: 900,
					},
					DialogHost,
				),
			);

			let observer = null;
			ctx.effect(() => {
				// 诊断：把「有没有找到行 / 有没有挂上按钮」说清楚，避免静默失效
				const stats = { rows: 0, decorated: 0 };
				const report = (force) => {
					const rows = document.querySelectorAll('[data-row-key^="workspace:"]').length;
					const decorated = document.querySelectorAll("[data-dsb-entry]").length;
					// 只在**计数变化**时打日志。
					// 原来每次 DOM 变动都打一行，而它自己又在 DOM 里挂按钮 →
					// hover 菜单、tooltip、动画都会触发，控制台瞬间刷满，
					// 主线程被 console + querySelectorAll 拖死（用户报的卡死）。
					if (!force && rows === stats.rows && decorated === stats.decorated) return;
					stats.rows = rows;
					stats.decorated = decorated;
					logDebug(`[${PLUGIN_ID}] 行=${rows} 已挂载按钮=${decorated}`);
				};

				scan();
				report(true);

				/*
				 * 观察器必须**合并 + 异步**，不能每条 mutation 都同步全量扫描。
				 *
				 * 传入的 records 里只关心「新增/移除了 workspace 行或入口按钮」，
				 * 其余（菜单开合、tooltip、marquee 动画、React 内部节点）一律忽略。
				 * 命中了也用 requestAnimationFrame 合并到下一帧，避免连环触发。
				 */
				let scheduled = 0;
				const relevant = (records) => {
					for (const record of records) {
						for (const node of record.addedNodes) {
							if (node.nodeType !== 1) continue;
							const el = /** @type {Element} */ (node);
							if (el.matches?.('[data-row-key^="workspace:"]') || el.querySelector?.('[data-row-key^="workspace:"]')) return true;
							if (el.matches?.("[data-dsb-entry]") || el.querySelector?.("[data-dsb-entry]")) return true;
						}
						for (const node of record.removedNodes) {
							if (node.nodeType !== 1) continue;
							const el = /** @type {Element} */ (node);
							if (el.matches?.("[data-dsb-entry]") || el.querySelector?.("[data-dsb-entry]")) return true;
							if (el.matches?.('[data-row-key^="workspace:"]')) return true;
						}
					}
					return false;
				};
				const schedule = (records) => {
					if (!relevant(records)) return;
					if (scheduled !== 0) return;
					scheduled = window.requestAnimationFrame(() => {
						scheduled = 0;
						scan();
						report(false);
					});
				};
				observer = new MutationObserver(schedule);
				observer.observe(document.body, { childList: true, subtree: true });

				// 行是异步渲染的，前 3 秒补扫几次，避免首次 MutationObserver 漏掉
				const timers = [300, 1000, 3000].map((delay) => setTimeout(() => { scan(); report(false); }, delay));

				return () => {
					for (const timer of timers) clearTimeout(timer);
					if (scheduled !== 0) window.cancelAnimationFrame(scheduled);
					observer?.disconnect();
					for (const node of document.querySelectorAll("[data-dsb-entry]")) node.remove();
				};
			}, "session-branch: sidebar entry");
		}

		/**
		 * 包一层：apply 里任何异常都在页面右上角显性报出来，
		 * 不再静默失败（上一版「点了没反应」就是异常被吞了）。
		 * @param {object} ctx - 客户端上下文。
		 */
		function applyWithDiagnostics(ctx) {
			try {
				apply(ctx);
				document.documentElement.setAttribute("data-dsb-loaded", "1");
			} catch (error) {
				console.error("[dsh-session-branch-tree] apply 失败", error);
				try {
					const box = document.createElement("div");
					box.setAttribute("data-dsb-fatal", "");
					box.style.cssText =
						"position:fixed;right:12px;bottom:12px;z-index:2147483647;max-width:520px;" +
						"padding:10px 12px;border-radius:8px;background:#FDF1F0;border:1px solid #E0B4B0;" +
						"color:#8E2A22;font:12px/18px ui-monospace,Consolas,monospace;white-space:pre-wrap;";
					box.textContent = `[dsh-session-branch-tree] 加载失败\n${String(error?.stack ?? error)}`;
					document.body.appendChild(box);
				} catch {
					// 连报错都挂不上就算了
				}
			}
		}

		exports.apply = applyWithDiagnostics;
		exports.name = "session-branch";
		// client 半边依赖的宿主服务。名字以官方插件为准（实测）：
		//   slots       —— 槽位注册（弹框靠它）
		//   sessions    —— 会话数据与动作
		//   workspaces  —— 工作区解析
		//   locale      —— 文案
		// 不声明就会在 ctx.get 时抛 "without inject"。
		exports.inject = ["slots", "sessions", "workspaces", "uiWorkspace", "locale"];
		return module.exports;
	},
});

