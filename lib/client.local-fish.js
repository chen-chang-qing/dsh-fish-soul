/** 本地鱼会话：工作区菜单和不支持该菜单的宿主设置页。 */
window.__ModuleLoader__.load({
	id: "dsh-fish-soul",
	chunk: "client.local-fish.js",
	factory: (require) => {
		const react = require("react");

		function LocalChatPane({ notify, api, ui }) {
			const { Skeleton, Notice, Group, Row, Button, Item } = ui;
			const [state, setState] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			async function load() { setState(await api("GET", "/sessions/local")); }
			react.useEffect(() => { void load(); }, []);
			async function create() {
				setBusy(true);
				const result = await api("POST", "/sessions/local", {});
				setBusy(false);
				if (result?.ok) { notify("已创建。请到 DSH 的会话列表打开「鱼 · 本地对话」"); await load(); }
				else notify(result?.error ?? "创建本地会话失败");
			}
			if (state === null) return Skeleton({ variant: "group", rows: 2 });
			if (!state?.ok) return Notice({ title: "本地会话读取失败", desc: state?.error, onRetry: load });
			return Group({ title: "本地鱼会话" },
				Row({ title: "新建本地对话", desc: "不需要平台账号。使用 DSH 中选择的模型，可选本机或云端。" },
					Button({ disabled: busy, onClick: create }, busy ? "创建中…" : "新建本地对话")),
				...(state.sessions ?? []).map((s) => Item({ key: s.sessionId, text: s.title })));
		}

		function installWorkspaceFishMenu(ctx, api, setWorkspaceMenuAvailable) {
			const menus = ctx.contextMenus;
			const navigation = ctx.uiWorkspace;
			if (typeof menus?.register !== "function" || typeof navigation?.openSession !== "function") return;
			const pending = new Set();
			let active = true;
			const dispose = menus.register({
				id: "fish-soul.new-local-session",
				target: "workspace",
				order: 250,
				resolve({ workspaceId }) {
					if (typeof workspaceId !== "string" || !workspaceId) return [];
					return [{
						id: "create", label: "新建鱼会话", icon: { key: "fish-soul.workspace-fish" }, disabled: pending.has(workspaceId),
						failureLabel: "无法打开鱼会话，请检查工作区列表",
						run: async () => {
							if (!active || pending.has(workspaceId)) return;
							pending.add(workspaceId);
							try {
								const intent = await api("GET", `/sessions/local/intent?workspaceId=${encodeURIComponent(workspaceId)}`);
								if (!active) return;
								if (!intent?.ok || !intent.nonce) {
									menus.notify(intent?.error ?? "无法核验新建鱼会话请求", false);
									return;
								}
								const result = await api("POST", "/sessions/local", { workspaceId, nonce: intent.nonce });
								if (!active) return;
								if (!result?.ok || !result.sessionId) {
									menus.notify(result?.error ?? "创建鱼会话失败", false);
									return;
								}
								navigation.openSession(result.sessionId);
							} finally { pending.delete(workspaceId); }
						}
					}];
				}
			});
			setWorkspaceMenuAvailable(true);
			return () => {
				active = false;
				dispose();
				setWorkspaceMenuAvailable(false);
			};
		}
		return { LocalChatPane, installWorkspaceFishMenu };
	}
});
