/**
 * dsh-session-branch-tree — 宿主半边。
 *
 * ## 为什么必须有这个文件
 *
 * DSH 的 client bundle 发现机制有一个硬前提：
 *
 *     for (const entry of ctx.loader.entries()) {
 *       if (entry.fiber === void 0) continue;   // ← 没有宿主实例的行被跳过
 *       ...
 *     }
 *     // 源码：@deepseek-ai/dsh-client-modules/lib/index.js  processOne()
 *
 * `entry.fiber` 是**宿主半边被 Loader 成功加载**之后才存在的运行时对象。
 * 一个包如果只有 `dsh.client` 而没有 `main`，它的 Loader 行就永远没有
 * fiber，于是 `client.js` 不会被加入页面 graph —— 浏览器端一行代码都跑不到。
 *
 * ## 这个文件现在做两件事
 *
 * 1. 存在，让 Loader 建出 fiber（上面那条前提）。
 * 2. 提供 `GET /plugins/dsh-session-branch-tree/turns`：统计指定会话的**轮数**。
 *
 * ## 为什么要宿主来算轮数
 *
 * 轮数在客户端的正确位置是 `projectionValues.sessionStats.val.turns`，
 * 但那个投影是**懒加载**的：只有打开过的会话才会被下发。
 * 实测（本机 15 个工作区）：
 *
 *   - `dsh-plugins` 工作区 106 个会话，投影缓存命中 **0**；
 *   - 只有当前正在看的那一个会话有 `sessionStats`。
 *
 * 所以「全部会话都显示轮数」这件事，浏览器端做不到 —— 必须读会话日志。
 *
 * 判据：日志里 `turn/end` 事件的条数，与官方 `sessionStats.val.turns`
 * 语义一致。实测 `session-b8d46406` 日志里 `turn/end` = 13，
 * 界面显示 13 轮，完全吻合（同一日志 `turn/start` = 14，含未结束的那一轮，
 * 所以用 `turn/end` 而不是 `turn/start`）。
 *
 * @module dsh-session-branch-tree
 */

import { readdir, readFile, stat, mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";

/** 插件诊断名（与 cordis.patch.yml 的条目 id 保持一致）。 */
export const name = "session-branch";

/** 需要宿主服务：HTTP 路由注册表。 */
export const inject = ["webServer"];

/** 轮数统计路由。 */
const TURNS_PATH = "/plugins/dsh-session-branch-tree/turns";

/** POST 体上限：只传会话 id 列表，1 MiB 足够宽裕。 */
const MAX_BODY_BYTES = 1024 * 1024;

/** 单次请求最多统计多少会话，防御异常输入。 */
const MAX_SESSIONS = 4000;

/** 并发统计的会话数。日志在磁盘上，并发太高反而抢 IO。 */
const CONCURRENCY = 6;

/**
 * 血缘扫描的并发度。
 *
 * 扫描是「读文件 + zstd 解压」的混合负载，串行会让磁盘与 CPU 轮流空转。
 * 实测（本机 552 个会话 / 806MB）：串行 45s，并发 32 约 26s；
 * 再往上调收益迅速衰减，且 worker_threads 并行反而更慢
 * （实测 worker×2 只快 1.3x，×8 直接退化）——瓶颈是内存分配与 IO，
 * 不是 CPU 核数，所以这里用**单线程 + 异步并发**，不引入 worker。
 */
const SCAN_CONCURRENCY = 32;

/**
 * 轮数结果缓存：日志绝对路径 → `{ mtimeMs, size, turns }`。
 *
 * 为什么要缓存：客户端每次打开弹框都会重新请求一遍，而会话日志里
 * 绝大多数字节不会变。按 `mtimeMs + size` 判断文件没动过就直接返回上次的
 * 结果 —— 复访几乎瞬时完成，只有真正追加过的会话才需要重新解压。
 *
 * 只增不减地放内存里即可：条目数 = 会话数，量级几十上百，无需淘汰。
 */
const turnResults = new Map();

/** 会话目录下的会话文件名（v1~v4 及无版本）。 */
const SESSION_FILE = /^session(\.v\d+)?\.jsonl(\.zstd)?$/;

/** zstd 帧魔数。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 血缘文件所在目录名（~/.dsh 下，与 task-board 等特性目录同级）。 */
const LINEAGE_DIRNAME = "session-branch-tree";

/** 测试/迁移时可经环境变量重定向血缘文件位置。 */
const LINEAGE_FILE_OVERRIDE = process.env.DSB_LINEAGE_FILE ?? "";

/** 血缘文件路径：~/.dsh/session-branch-tree/lineage.json（测试可被 DSB_LINEAGE_FILE 覆盖）。 */
function lineageFilePath(home) {
	return LINEAGE_FILE_OVERRIDE || path.join(home, LINEAGE_DIRNAME, "lineage.json");
}

/** 统一会话 id 形态：剥掉 "session-" 前缀，取裸 uuid（血缘文件键与值的规范形态）。 */
const bare = (id) => (id ?? "").replace(/^session-/, "");

/**
 * 解析 DSH 主目录：`$DSH_HOME` > `~/.dsh`。
 * @returns {string} 主目录绝对路径。
 */
function resolveDshHome() {
	const configured = (process.env.DSH_HOME ?? "").trim();
	if (configured !== "") return configured;
	return path.join(homedir(), ".dsh");
}

/**
 * 把一个可能多帧的 zstd 缓冲解压成文本。
 *
 * 会话日志是**追加写**的，因此文件里通常有多个独立的 zstd 帧
 * （每批追加一个帧）。`zstdDecompressSync` 只吃第一帧，
 * 所以这里按魔数切开逐帧解压，再拼接。
 *
 * 尾部可能有一个写了一半的帧（进程被杀），解压失败就跳过 —— 那是预期内的。
 *
 * @param {Buffer} buffer - 原始文件内容。
 * @returns {string} 解压后的文本；完全解不出时为空串。
 */
function decompressAll(buffer) {
	const offsets = [];
	let index = 0;
	for (;;) {
		const found = buffer.indexOf(ZSTD_MAGIC, index);
		if (found < 0) break;
		offsets.push(found);
		index = found + ZSTD_MAGIC.length;
	}
	if (offsets.length === 0) {
		// 不是 zstd（可能是纯文本 jsonl），直接当文本用
		return buffer.toString("utf8");
	}
	const parts = [];
	for (let i = 0; i < offsets.length; i += 1) {
		const start = offsets[i];
		const end = i + 1 < offsets.length ? offsets[i + 1] : buffer.length;
		try {
			parts.push(zstdDecompressSync(buffer.subarray(start, end)).toString("utf8"));
		} catch {
			// 撕裂的尾帧：跳过
		}
	}
	return parts.join("");
}

/**
 * 统计一份日志文本里的轮数，并顺带取出会话创建时间与 fork 父指针。
 *
 * 判据是 `turn/end` 的条数（见文件头注释里的实测依据）。
 * 同时兼容「一份日志继承了父会话前缀」的情况：fork 出来的会话，
 * 日志头部之后的事件属于它自己，但 `turn/end` 在继承段里也有一份。
 * 这里不做切分，直接全量计数 —— 与官方 `sessionStats.val.turns`
 * 的口径一致（官方也是按整个物化日志算的）。
 *
 * `createdAt` 取自日志第一行（`{"type":"session","createdAt":…}`）。
 * 为什么需要它：官方**客户端**的会话摘要里没有创建时间这个字段
 * （实测字段只有 id/title/blank/updatedAt/running/…），
 * 所以弹框里「创建」那一列一直是空的。这里顺手读出来，一次扫描两件事。
 *
 * ⚠️ 父子血缘**不在这里取**：0.3.0 起血缘统一进本地文件
 * `~/.dsh/session-branch-tree/lineage.json`（见下方 lineage 子系统）——
 * 文件是父子关系的唯一入口，包括 11 月后桌面日志头不写 `parentSession`
 * 的会话（由 isSeeded 前缀继承 + LCP 在扫描时还原，source 标 "seed"）。
 *
 * @param {string} text - 解压后的日志文本。
 * @returns {{ turns: number, createdAt: number | undefined }} 轮数与创建时间。
 */
function readSessionFacts(text) {
	let turns = 0;
	let createdAt;
	let start = 0;
	while (start < text.length) {
		const end = text.indexOf("\n", start);
		const line = end === -1 ? text.slice(start) : text.slice(start, end);
		start = end === -1 ? text.length : end + 1;
		if (line === "") continue;
		const maybeTurn = line.indexOf("turn/end") !== -1;
		// 头部只可能在文件最前面几行，找到一次就不必再判断
		const maybeHeader = createdAt === undefined && line.indexOf("\"session\"") !== -1;
		if (!maybeTurn && !maybeHeader) continue;
		try {
			const record = JSON.parse(line);
			if (maybeTurn && record?.type === "turn/end") turns += 1;
			if (
				maybeHeader &&
				record?.type === "session" &&
				typeof record?.createdAt === "number"
			) {
				createdAt = record.createdAt;
			}
		} catch {
			// 半行/坏行：跳过
		}
	}
	return { turns, createdAt };
}

/**
 * 读一个会话目录里最新的日志文件，统计轮数并取出创建时间。
 * @param {string} dir - 会话目录。
 * @returns {Promise<{ turns: number, createdAt: number | undefined }>} 统计结果。
 */
async function turnsOfDir(dir) {
	let entries;
	try {
		entries = await readdir(dir);
	} catch {
		return { turns: 0, createdAt: undefined };
	}
	const files = entries.filter((entry) => SESSION_FILE.test(entry)).sort();
	if (files.length === 0) return { turns: 0, createdAt: undefined };
	// 版本号更大的在后（session.v4 > session.v3），取最后一个
	const latest = path.join(dir, files[files.length - 1]);
	let stats;
	try {
		stats = await stat(latest);
	} catch {
		return { turns: 0, createdAt: undefined };
	}
	// 文件没变过 → 上次算的结果就还是对的（会话日志只追加，不重写）
	const cached = turnResults.get(latest);
	if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
		return { turns: cached.turns, createdAt: cached.createdAt };
	}
	let buffer;
	try {
		buffer = await readFile(latest);
	} catch {
		return { turns: 0, createdAt: undefined };
	}
	const facts = readSessionFacts(decompressAll(buffer));
	turnResults.set(latest, {
		mtimeMs: stats.mtimeMs,
		size: stats.size,
		turns: facts.turns,
		createdAt: facts.createdAt,
	});
	return facts;
}

/**
 * 建一张「会话 id → 会话目录」的索引。
 *
 * 为什么不按 id 逐个试路径：`sessions/` 下的布局是
 * `sessions/<工作区目录>/<sessionId>/`，而工作区目录名是 cwd 编码出来的，
 * 无法直接拼。之前是每个 id 都 `readdir(sessions/<id>)` 失败一次、
 * 再遍历所有工作区目录各试一次 —— 106 个会话 × 15 个工作区 ≈ 1600 次
 * 注定失败的 `readdir`，这才是首轮要等几秒的真正原因。
 *
 * 现在只 `readdir` 两次层级（1 + 工作区数 ≈ 16 次），再查内存表。
 *
 * @param {string} sessionsRoot - `sessions` 根目录。
 * @returns {Promise<Map<string, string>>} 会话 id → 目录绝对路径。
 */
async function indexSessions(sessionsRoot) {
	const index = new Map();
	let roots;
	try {
		roots = await readdir(sessionsRoot, { withFileTypes: true });
	} catch {
		return index;
	}
	for (const root of roots) {
		if (!root.isDirectory()) continue;
		const rootDir = path.join(sessionsRoot, root.name);
		// 顶层目录本身可能就是某个会话（无工作区归属的旧数据）
		index.set(root.name, rootDir);
		let children;
		try {
			children = await readdir(rootDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const child of children) {
			if (!child.isDirectory()) continue;
			index.set(child.name, path.join(rootDir, child.name));
		}
	}
	return index;
}

// ═══════════════════════════════════════════════════════════════
// 血缘文件（父子关系唯一入口）
//
// 文件：~/.dsh/session-branch-tree/lineage.json
//   { version, generatedAt, parents: { <子会话id(裸)>: { parentId, source, at } } }
//
// 行为（按用户规范）：
//   - 启动时文件**不存在** → 全量扫描一次日志并写入（此后不再扫描）；
//   - 文件**已存在** → 只加载，不再处理；
//   - 会话父子关系**只读这个文件**（GET /lineage 下发给客户端）；
//   - 对父子关系的**一切修改只写这个文件**（POST /lineage 合并落盘，
//     fork 钩子在客户端调它）。
//
// 扫描时的血缘来源：
//   - source "log"  —— 日志头 parentSession（子代理会话 37/37、
//     10-31 前的手动 fork 5/5；11 月后桌面会话一律没有）；
//   - source "seed" —— isSeeded=true 的会话日志继承了源会话的事件前缀
//     （时间戳保真），用「最长公共事件前缀 + 父必须创建更早」还原
//     直接父会话。这是 11 月后桌面会话血缘的**主来源**
//     （实测 2026-11-30：需求工作区 22/26 条由此还原）。
// ═══════════════════════════════════════════════════════════════

/**
 * 定位一份会话日志里所有 zstd 帧的起始偏移。
 *
 * 会话日志是追写产生的，每批追加一个独立帧，因此一个文件里通常有几千帧
 * （实测前 40 大文件合计 11 万帧，平均 2769 帧/文件）。要把日志读成文本，
 * 就必须逐帧解压再拼接。
 *
 * @param {Buffer} buffer - 文件原始字节。
 * @returns {number[]} 各帧起始偏移；空数组表示不是 zstd（纯文本 jsonl）。
 */
function frameOffsets(buffer) {
	const offsets = [];
	let index = 0;
	for (;;) {
		const found = buffer.indexOf(ZSTD_MAGIC, index);
		if (found < 0) break;
		offsets.push(found);
		index = found + ZSTD_MAGIC.length;
	}
	return offsets;
}

/**
 * 只解压**首帧**并返回其文本。
 *
 * 为什么只需要首帧：`session` 头（含 id / createdAt / isSeeded /
 * parentSession / origin）是日志的**第一行**，必然落在首帧里。
 * 实测本机 552 个会话，首帧解压合计 846ms，而全帧解压要 27s ——
 * 这一项就砍掉了 $ 96% $ 的解压量。
 *
 * @param {Buffer} buffer - 文件原始字节。
 * @param {number[]} offsets - 帧偏移（frameOffsets 的结果）。
 * @returns {string} 首帧文本；解不出时为空串。
 */
function firstFrameText(buffer, offsets) {
	if (offsets.length === 0) return buffer.toString("utf8");
	const end = offsets.length > 1 ? offsets[1] : buffer.length;
	try {
		return zstdDecompressSync(buffer.subarray(offsets[0], end)).toString("utf8");
	} catch {
		return "";
	}
}

/**
 * 从一行 JSON 文本里直接抠出 `[time, type]`，**不建对象**。
 *
 * 为什么不用 `JSON.parse`：事件序列只需要两个字段，而全量 parse
 * 138 万行要 17s（实测），字符串定位只要 117ms —— 差两个数量级。
 *
 * 只接受**顶层**字段：`time` 必须出现在 `"data":` 之前，避免误取
 * 事件载荷内部的 time。取不到就是 null，调用方按坏行跳过。
 *
 * @param {string} line - 单行文本（无换行）。
 * @returns {[number, string] | null} 事件键；格式不符时 null。
 */
function pickEventKey(line) {
	const typeAt = line.indexOf('"type":"');
	if (typeAt < 0) return null;
	const typeStart = typeAt + 8;
	const typeEnd = line.indexOf('"', typeStart);
	if (typeEnd < 0) return null;
	const timeAt = line.indexOf('"time":');
	if (timeAt < 0) return null;
	// time 落在 data 内部 = 嵌套字段，不是事件顶层时间戳
	const dataAt = line.indexOf('"data":');
	if (dataAt >= 0 && timeAt > dataAt) return null;
	let pos = timeAt + 7;
	while (pos < line.length && (line.charCodeAt(pos) === 32 || line.charCodeAt(pos) === 9)) pos += 1;
	const numStart = pos;
	if (line.charCodeAt(pos) === 45) pos += 1;
	while (pos < line.length) {
		const c = line.charCodeAt(pos);
		if (c < 48 || c > 57) break;
		pos += 1;
	}
	if (pos === numStart) return null;
	const time = Number(line.slice(numStart, pos));
	if (!Number.isFinite(time)) return null;
	return [time, line.slice(typeStart, typeEnd)];
}

/**
 * 从已解压的日志文本里抽取 `(time, type)` 事件序列。
 *
 * `agent/inbox/spliced` 是启动期簿记事件，不参与前缀比对。
 *
 * @param {string} text - 解压后的日志全文。
 * @returns {Array<[number, string]>} 事件键序列。
 */
function extractEvents(text) {
	const ev = [];
	let start = 0;
	while (start < text.length) {
		let end = text.indexOf("\n", start);
		if (end === -1) end = text.length;
		if (end > start) {
			const line = text.slice(start, end);
			// 先做廉价排除：没有 time 字段、或是启动期簿记事件的整行跳过
			if (line.indexOf('"time":') !== -1 && line.indexOf("agent/inbox/spliced") === -1) {
				const key = pickEventKey(line);
				if (key !== null) ev.push(key);
			}
		}
		start = end + 1;
	}
	return ev;
}

/**
 * 解析一份日志**首帧**为血缘扫描所需的会话头。
 *
 * 只解首帧、只 parse 第一行：header 一定在第一行（见 firstFrameText 注释）。
 * 返回的对象里带着 `buffer` / `offsets`，供**确实需要事件序列**的调用方
 * （只有 isSeeded 会话要做前缀比对）再补全，避免无谓的全帧解压。
 *
 * @param {string} dir - 会话目录。
 * @returns {Promise<{id: string, createdAt: number, isSeeded: boolean, parentSession: string | null, origin?: string, dir: string} | null>}
 */
async function readLogHeader(dir) {
	let files;
	try {
		files = (await readdir(dir)).filter((f) => SESSION_FILE.test(f)).sort();
	} catch {
		return null;
	}
	if (files.length === 0) return null;
	let buffer;
	try {
		buffer = await readFile(path.join(dir, files[files.length - 1]));
	} catch {
		return null;
	}
	const offsets = frameOffsets(buffer);
	const head = firstFrameText(buffer, offsets);
	if (head === "") return null;
	const nl = head.indexOf("\n");
	let header;
	try {
		header = JSON.parse((nl === -1 ? head : head.slice(0, nl)).trim());
	} catch {
		return null;
	}
	if (header === null || header.type !== "session" || typeof header.createdAt !== "number") return null;
	return {
		id: typeof header.id === "string" && header.id !== "" ? bare(header.id) : bare(path.basename(dir)),
		createdAt: header.createdAt,
		isSeeded: header.isSeeded === true,
		parentSession:
			typeof header.parentSession === "string" && header.parentSession !== "" ? bare(header.parentSession) : null,
		/** 会话来源（"subagent" = 子代理会话；桌面会话无此字段）——用于子代理计数。 */
		origin: typeof header.origin === "string" && header.origin !== "" ? header.origin : undefined,
		// 只有需要事件序列时才用得上的惰性素材，不重复读盘
		dir,
		buffer,
		offsets,
		ev: null,
	};
}

/**
 * 补全某会话的事件序列（仅 isSeeded 会话需要）。
 *
 * 这一步要全帧解压，是扫描里最贵的操作，所以**按需调用**：
 * 工作区里没有种子会话时整区都不会走到这里。
 *
 * @param {{buffer: Buffer, offsets: number[], ev: Array<[number, string]> | null}} row - readLogHeader 的返回值。
 * @returns {Array<[number, string]>} 事件键序列。
 */
function ensureEvents(row) {
	if (row.ev !== null) return row.ev;
	const { buffer, offsets } = row;
	let text;
	if (offsets.length === 0) {
		text = buffer.toString("utf8");
	} else {
		const parts = [];
		for (let i = 0; i < offsets.length; i += 1) {
			const start = offsets[i];
			const end = i + 1 < offsets.length ? offsets[i + 1] : buffer.length;
			try {
				parts.push(zstdDecompressSync(buffer.subarray(start, end)).toString("utf8"));
			} catch {
				// 撕裂的尾帧：跳过
			}
		}
		text = parts.join("");
	}
	row.ev = extractEvents(text);
	return row.ev;
}

/**
 * 以受限并发跑一批异步任务，结果按输入顺序返回。
 *
 * 扫描是「读文件 + 解压」的混合负载：单线程串行会让磁盘与 CPU
 * 轮流空转。并发度取 32 —— 实测比串行快约 $ 1.7\times $，
 * 再往上调收益迅速衰减（磁盘随机读与 zstd 解压都不是纯 CPU 瓶颈）。
 *
 * @template T, R
 * @param {T[]} items - 输入项。
 * @param {number} limit - 并发上限。
 * @param {(item: T) => Promise<R>} fn - 处理函数。
 * @returns {Promise<R[]>} 与输入同序的结果。
 */
async function mapLimit(items, limit, fn) {
	const results = new Array(items.length);
	let cursor = 0;
	const worker = async () => {
		for (;;) {
			const mine = cursor;
			cursor += 1;
			if (mine >= items.length) return;
			results[mine] = await fn(items[mine]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

/**
 * 全量扫描：按工作区逐个还原父子血缘。
 *
 * 每个工作区独立计算（fork 的种子继承发生在同一工作区日志之间）；
 * 工作区内按 createdAt 升序处理，种子会话只与「创建更早」的候选比前缀。
 * @param {string} root - sessions 根目录。
 * @returns {Promise<Record<string, {parentId: string, source: string, at: number}>>}
 */
async function scanAllLineage(root) {
	const parents = {};
	let wsList;
	try {
		wsList = await readdir(root, { withFileTypes: true });
	} catch {
		return parents;
	}
	for (const ws of wsList.filter((d) => d.isDirectory())) {
		const wsDir = path.join(root, ws.name);
		let entries;
		try {
			entries = await readdir(wsDir, { withFileTypes: true });
		} catch {
			continue;
		}
		// 阶段一：并发读首帧 header（不解压全帧）
		const rows = (
			await mapLimit(
				entries.filter((x) => x.isDirectory()),
				SCAN_CONCURRENCY,
				(d) => readLogHeader(path.join(wsDir, d.name)),
			)
		).filter((row) => row !== null);
		if (rows.length === 0) continue;

		/*
		 * 阶段二：只有当本工作区存在种子会话时，才补全事件序列。
		 *
		 * 前缀比对需要**候选**也带 ev，所以一旦有种子，整区都要补；
		 * 而没有种子的工作区（本机 29 个里 20 个）完全不进这一步，
		 * 这是本次优化里最省的一块。
		 */
		if (rows.some((row) => row.isSeeded)) {
			for (const row of rows) ensureEvents(row);
		}

		rows.sort((a, b) => a.createdAt - b.createdAt);
		for (const s of rows) {
			if (s.parentSession !== null) {
				// log 来源条目带子会话 origin：客户端据此统计每个会话的子代理数
				parents[s.id] = {
					parentId: s.parentSession,
					source: "log",
					at: Date.now(),
					...(s.origin ? { origin: s.origin } : {}),
				};
				continue;
			}
			if (!s.isSeeded) continue;
			let best = null;
			let bestLen = 0;
			if (s.ev === null) ensureEvents(s);
			for (const o of rows) {
				if (o === s || o.createdAt >= s.createdAt) continue;
				if (o.ev === null) ensureEvents(o);
				let n = 0;
				const lim = Math.min(s.ev.length, o.ev.length);
				while (n < lim && s.ev[n][0] === o.ev[n][0] && s.ev[n][1] === o.ev[n][1]) n += 1;
				if (n > bestLen) {
					bestLen = n;
					best = o;
				}
			}
			if (best !== null) parents[s.id] = { parentId: best.id, source: "seed", at: Date.now() };
		}
	}
	return parents;
}

/** 内存态：ready 后 GET /lineage 直接回它；POST /lineage 合并进它并落盘。 */
const lineageState = { ready: false, pending: false, parents: {} };

/**
 * 原子写血缘文件（tmp + rename），**串行**执行。
 *
 * 并发写会互相覆盖同一个 tmp，后一个 rename 时源文件已被移走
 * → ENOENT → 接口 500（客户端一次 fork 可能并发发两个 POST）。
 */
let writeLineageChain = Promise.resolve();

async function writeLineageFile(file, parents, version = 1) {
	const run = async () => {
		await mkdir(path.dirname(file), { recursive: true });
		// 随机后缀，降低与其他进程碰撞的概率；顺序由上面的串行链保证
		const tmp = `${file}.${process.pid.toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
		await writeFile(tmp, JSON.stringify({ version, generatedAt: Date.now(), parents }, null, 1), "utf8");
		await rename(tmp, file);
	};
	// 失败不卡死后续写入：吞掉结果，只保留顺序语义
	writeLineageChain = writeLineageChain.then(run, run);
	return writeLineageChain;
}

/** 血缘文件格式版本：v2 = 条目带 origin（供子代理计数）。升版触发一次重扫。 */
const LINEAGE_FILE_VERSION = 2;

/**
 * 初始化血缘文件。
 *
 * 文件已存在且版本当前 → 只加载，不再扫描；
 * 缺失/损坏/**版本较旧** → 全量扫描并写入（版本升级只发生一次）。
 * @param {string} home - DSH 主目录。
 * @returns {Promise<string>} 完成摘要（用于日志）。
 */
async function initLineage(home) {
	const file = lineageFilePath(home);
	let existing = null;
	try {
		existing = JSON.parse(await readFile(file, "utf8"));
	} catch {
		existing = null;
	}
	const usable =
		existing !== null &&
		existing.parents !== null &&
		typeof existing.parents === "object" &&
		existing.version === LINEAGE_FILE_VERSION;
	if (usable) {
		lineageState.parents = existing.parents;
		lineageState.ready = true;
		return `已有文件，跳过扫描（${Object.keys(existing.parents).length} 条）`;
	}
	lineageState.pending = true;
	const started = Date.now();
	const parents = await scanAllLineage(path.join(home, "sessions"));
	await writeLineageFile(file, parents, LINEAGE_FILE_VERSION);
	lineageState.parents = parents;
	lineageState.pending = false;
	lineageState.ready = true;
	const why =
		existing !== null
			? `版本升级 v${existing.version ?? 1}→v${LINEAGE_FILE_VERSION}，重新扫描`
			: "首次扫描";
	return `${why}：${Object.keys(parents).length} 条血缘，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`;
}

/**
 * 宿主半边入口。
 * @param {import("@deepseek-ai/cordis").Context} ctx - 宿主上下文。
 */
export function apply(ctx) {
	const logger = ctx.logger ?? console;
	const home = resolveDshHome();
	const sessionsRoot = path.join(home, "sessions");

	/**
	 * 请求准入。
	 *
	 * ⚠️ 这里曾经自己写了一个 Origin 白名单正则，只放行
	 * `http(s)://127.0.0.1|localhost`，结果把 DSH **桌面端** 的请求全拒了 ——
	 * Electron 页面的来源是 `dsh-app://app`，不是 http。
	 * 表现：接口用 curl 测完全正常，但插件里的 fetch 永远 403，
	 * 于是轮数一直是 0，且客户端只在 console 里留一行提示，很容易被忽略。
	 *
	 * 正确做法是复用官方准入（`dsh-workspace-organizer` 同款）：
	 *   1. 有 `connection` 服务就用它的 `requestRejection()`
	 *      —— Host/Origin 围栏 + 浏览器会话鉴权，官方自己知道哪些来源合法；
	 *   2. 拿不到 `connection` 才退回「Origin 与 Host 同源」的朴素比对。
	 *
	 * 用 `ctx.get()` 而不是属性访问：`connection` 是可选依赖，
	 * 直接 `ctx.connection` 在未声明 inject 时会抛异常。
	 *
	 * @param {import("node:http").IncomingMessage} req - 请求。
	 * @param {import("node:http").ServerResponse} res - 响应。
	 * @returns {boolean} 是否已拒绝（响应已写）。
	 */
	const rejected = (req, res) => {
		let connection;
		try {
			connection = typeof ctx.get === "function" ? ctx.get("connection") : undefined;
		} catch {
			connection = undefined;
		}
		if (typeof connection?.requestRejection === "function") {
			const rejection = connection.requestRejection(req);
			if (rejection === undefined) return false;
			res.statusCode = rejection;
			res.end();
			return true;
		}
		const origin = req.headers.origin;
		const host = req.headers.host;
		if (typeof origin === "string" && origin !== "" && host !== undefined) {
			/*
			 * 只有 http(s) 的 Origin 才可能是「另一个网站」发起的跨站请求。
			 * 桌面端页面跑在自定义协议下（`dsh-app://app`），它的 Origin
			 * 天然不等于 http 的 Host，但那不是跨站，而是**应用自己**。
			 * 把非 http(s) 的来源直接放行，避免上一版把自家请求 403 的坑。
			 */
			const isHttpOrigin = /^https?:\/\//i.test(origin);
			if (isHttpOrigin) {
				try {
					if (new URL(origin).host !== host) {
						res.statusCode = 403;
						res.end();
						return true;
					}
				} catch {
					res.statusCode = 403;
					res.end();
					return true;
				}
			}
		}
		return false;
	};

	/**
	 * 处理 `POST /plugins/dsh-session-branch-tree/turns`。
	 *
	 * 请求体：`{ sessionIds: string[] }`
	 * 响应体：`{ turns: { [sessionId]: number }, createdAt: { [sessionId]: number } }`
	 *
	 * ⚠️ 父子血缘不走这个接口：0.3.0 起统一走 /lineage（本地文件唯一入口）。
	 */
	const handler = async (req, res) => {
		const sendJson = (status, payload) => {
			if (res.headersSent) return;
			res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify(payload));
		};

		if (rejected(req, res)) return;
		if (req.method !== "POST") {
			sendJson(405, { error: "POST only" });
			return;
		}

		try {
			const body = await readBody(req);
			let parsed;
			try {
				parsed = JSON.parse(body);
			} catch {
				sendJson(400, { error: "invalid JSON" });
				return;
			}
			const ids = Array.isArray(parsed?.sessionIds)
				? parsed.sessionIds.filter((id) => typeof id === "string" && id !== "").slice(0, MAX_SESSIONS)
				: [];

			/*
			 * 一次建索引，再按索引并发统计。
			 *
			 * 之前的写法是「每个 id 都去试路径」：先 `readdir(sessions/<id>)`
			 * 失败一次，再遍历所有工作区目录各试一次 —— 106 个会话 × 15 个工作区
			 * ≈ 1600 次注定失败的 syscall，首轮自然要等好几秒。
			 */
			const index = await indexSessions(sessionsRoot);
			const turns = {};
			/** 会话创建时间（客户端摘要里没有，靠日志头补）。 */
			const createdAt = {};
			let cursor = 0;
			const worker = async () => {
				for (;;) {
					const mine = cursor;
					cursor += 1;
					if (mine >= ids.length) return;
					const sessionId = ids[mine];
					const dir = index.get(sessionId);
					if (dir === undefined) {
						turns[sessionId] = 0;
						continue;
					}
					const facts = await turnsOfDir(dir);
					turns[sessionId] = facts.turns;
					if (typeof facts.createdAt === "number") createdAt[sessionId] = facts.createdAt;
				}
			};
			await Promise.all(
				Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => worker()),
			);
			sendJson(200, { turns, createdAt });
		} catch (error) {
			logger.warn?.(`session-branch: 统计轮数失败：${String(error)}`);
			sendJson(500, { error: "internal error" });
		}
	};

	ctx.effect(
		() =>
			ctx.webServer.register({
				kind: "exact",
				path: TURNS_PATH,
				handler,
			}),
		`session-branch: ${TURNS_PATH}`,
	);

	/**
	 * 处理 `GET|POST /plugins/dsh-session-branch-tree/lineage`。
	 *
	 * GET  → `{ ready, pending, parents }`：客户端弹框的父子关系**只读这里**；
	 * POST → 请求体 `{ childId, parentId }`：对父子关系的修改**只写血缘文件**
	 *        （fork 钩子 / 人工修正都走它），合并后原子落盘。
	 */
	const lineageHandler = async (req, res) => {
		const sendJsonL = (status, payload) => {
			if (res.headersSent) return;
			res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify(payload));
		};
		if (rejected(req, res)) return;
		if (req.method === "GET") {
			sendJsonL(200, {
				ready: lineageState.ready,
				pending: lineageState.pending,
				parents: lineageState.parents,
			});
			return;
		}
		if (req.method === "POST") {
			try {
				const body = await readBody(req);
				let parsed;
				try {
					parsed = JSON.parse(body);
				} catch {
					sendJsonL(400, { error: "invalid JSON" });
					return;
				}
				const childId = bare(parsed?.childId);
				const parentId = bare(parsed?.parentId);
				if (childId === "" || parentId === "" || childId === parentId) {
					sendJsonL(400, { error: "childId/parentId 必填且不能相同" });
					return;
				}
				lineageState.parents[childId] = { parentId, source: "manual", at: Date.now() };
				await writeLineageFile(lineageFilePath(home), lineageState.parents, LINEAGE_FILE_VERSION);
				sendJsonL(200, { ok: true, entry: lineageState.parents[childId] });
			} catch (error) {
				logger.warn?.(`session-branch: 写血缘失败：${String(error)}`);
				sendJsonL(500, { error: "internal error" });
			}
			return;
		}
		sendJsonL(405, { error: "GET or POST only" });
	};
	ctx.effect(
		() =>
			ctx.webServer.register({
				kind: "exact",
				path: "/plugins/dsh-session-branch-tree/lineage",
				handler: lineageHandler,
			}),
		"session-branch: /lineage",
	);

	// 首次启动后台扫描（不阻塞宿主启动）；文件已存在时只加载、不再处理。
	ctx.effect(() => {
		initLineage(home)
			.then((summary) => {
				const line = `session-branch: 血缘文件就绪（${summary}）`;
				if (typeof logger.info === "function") logger.info(line);
				else console.log(line);
			})
			.catch((error) => logger.warn?.(`session-branch: 血缘扫描失败：${String(error)}`));
		return () => {};
	}, "session-branch: lineage init");
}

/**
 * 读完请求体（带大小上限）。
 * @param {import("node:http").IncomingMessage} req - 请求对象。
 * @returns {Promise<string>} 请求体文本。
 */
function readBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				reject(new Error("body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

// 供测试/独立脚本直接调用（cordis 只认 name/apply/inject，多出的导出无副作用）。
export { scanAllLineage, lineageFilePath, initLineage };
