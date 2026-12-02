// 吃什么投票后端。路由：
//   POST /poll                {title, options[]}        -> {id, ...状态}   建房间
//   GET  /poll/:id                                      -> 状态            读票数
//   POST /poll/:id/vote       {device, options[]}       -> 状态            整组覆盖该设备的多选
//   POST /poll/:id/close      {}                        -> 状态            关票
// 状态: {id, title, options[], counts{option:n}, voters, closed}
// 一个投票房间 = 一个 Durable Object（强一致，票数即时可见）。房间 1 天后自动过期。

const EXPIRE_MS = 24 * 60 * 60 * 1000;
const MAX_OPTIONS = 40;

// 菜单（与 fun/eat-picker.html 的 MENUS 保持同步）：飞书 bot 按距离建房时在这里展开
const MENUS = {
	"步行": ["小笼包", "重庆小面", "螺蛳粉", "板面", "附近铁锅炖", "附近牛肉火锅", "金渔川菜", "濠七糟粕醋"],
	"近的": ["阿招鸡煲", "王繁星", "嫩牛家", "沙胆彪", "很久以前", "二胖铁锅炖", "山河屯铁锅炖", "fiveguys 汉堡"],
	"中等距离": ["dt51糟粕醋", "dt51 云南菜", "川菜懒人业余厨房", "世纪金源新疆菜", "世纪金源寿司郎", "白塔寺悠航", "白塔寺野瓦猫云南菜"],
	"比较远的": ["云南菜野果", "湘菜徐小黑"],
};

const CORS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type",
};

function json(data, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json", ...CORS },
	});
}

export class Poll {
	constructor(state) {
		this.state = state;
	}

	async fetch(request) {
		const url = new URL(request.url);
		const action = url.pathname.split("/").pop();
		const poll = await this.state.storage.get("poll");

		if (action === "create") {
			const body = await request.json();
			const options = Array.isArray(body.options)
				? [...new Set(body.options.filter((o) => typeof o === "string" && o.trim()))]
				: [];
			if (options.length < 2 || options.length > MAX_OPTIONS)
				return json({ error: "需要 2~40 个候选" }, 400);
			const created = {
				id: body.id,
				title: typeof body.title === "string" ? body.title.slice(0, 60) : "今天吃什么",
				options,
				votes: {}, // device -> [option]（多选）
				closed: false,
				createdAt: Date.now(),
			};
			await this.state.storage.put("poll", created);
			await this.state.storage.setAlarm(Date.now() + EXPIRE_MS);
			return json(view(created));
		}

		if (!poll || Date.now() - poll.createdAt > EXPIRE_MS) return json({ error: "投票不存在或已过期" }, 404);

		if (action === "vote") {
			const body = await request.json();
			if (poll.closed) return json({ error: "已关票" }, 409);
			const chosen = Array.isArray(body.options)
				? [...new Set(body.options.filter((option) => poll.options.includes(option)))]
				: null;
			if (typeof body.device !== "string" || chosen === null) return json({ error: "无效投票" }, 400);
			const device = body.device.slice(0, 64);
			if (chosen.length === 0) delete poll.votes[device];
			else poll.votes[device] = chosen;
			await this.state.storage.put("poll", poll);
			return json(view(poll));
		}

		if (action === "close") {
			poll.closed = true;
			await this.state.storage.put("poll", poll);
			return json(view(poll));
		}

		return json(view(poll));
	}

	async alarm() {
		await this.state.storage.deleteAll();
	}
}

function view(poll) {
	const counts = Object.fromEntries(poll.options.map((option) => [option, 0]));
	for (const chosen of Object.values(poll.votes)) {
		// 旧房间的单选数据是字符串，兼容读成单元素组
		for (const option of Array.isArray(chosen) ? chosen : [chosen]) if (option in counts) counts[option]++;
	}
	return {
		id: poll.id,
		title: poll.title,
		options: poll.options,
		counts,
		voters: Object.keys(poll.votes).length,
		closed: poll.closed,
	};
}

export default {
	async fetch(request, env) {
		if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
		const url = new URL(request.url);
		const parts = url.pathname.split("/").filter(Boolean); // ["poll", id?, action?]
		if (parts[0] !== "poll") return json({ error: "not found" }, 404);

		// POST /poll：房间号在这里生成，转给对应的 DO 初始化。
		// 支持两种候选来源：options 直接给（页面用），distances 按距离展开（飞书 bot 用）。
		if (parts.length === 1 && request.method === "POST") {
			const body = JSON.parse((await request.text()) || "{}");
			if (Array.isArray(body.distances)) {
				const distances = body.distances.length ? body.distances : Object.keys(MENUS);
				const unknown = distances.filter((distance) => !(distance in MENUS));
				if (unknown.length)
					return json(
						{ error: `没有这个距离：${unknown.join("、")}。可选：${Object.keys(MENUS).join("、")}` },
						400,
					);
				body.options = distances.flatMap((distance) => MENUS[distance]);
				body.title ??= distances.join(" + ");
			}
			const id = [...crypto.getRandomValues(new Uint8Array(4))]
				.map((byte) => "abcdefghjkmnpqrstuvwxyz23456789"[byte % 31])
				.join("");
			const stub = env.POLL.get(env.POLL.idFromName(id));
			return stub.fetch(`https://poll/${id}/create`, {
				method: "POST",
				body: JSON.stringify({ ...body, id }),
			});
		}

		const id = parts[1];
		if (!id) return json({ error: "not found" }, 404);
		const stub = env.POLL.get(env.POLL.idFromName(id));
		return stub.fetch(`https://poll/${parts.slice(1).join("/")}`, {
			method: request.method,
			body: request.method === "POST" ? await request.text() : undefined,
		});
	},
};
