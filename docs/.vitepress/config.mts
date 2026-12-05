import { defineConfig } from "vitepress";

/**
 * MiniSearch only splits on whitespace and punctuation, so a Chinese sentence
 * becomes a handful of very long tokens that a query rarely matches. Indexing
 * Han runs as overlapping bigrams keeps multi-character queries searchable;
 * Latin segments keep word-level tokens. The same function tokenizes queries.
 *
 * VitePress ships this function to the browser and revives it with
 * `new Function`, which evaluates it in global scope: it must stay
 * self-contained and not reference module-scope values.
 */
function tokenizeForSearch(text: string): string[] {
	const hanRun = /\p{Script=Han}+/u;
	const hanSplit = /(\p{Script=Han}+)/u;
	const nonWord = /[\s\p{P}]+/u;
	const tokens: string[] = [];
	for (const segment of text.split(hanSplit)) {
		if (!segment) continue;
		if (hanRun.test(segment)) {
			for (let i = 0; i < segment.length; i++) {
				tokens.push(segment.slice(i, i + 2));
			}
		} else {
			tokens.push(...segment.split(nonWord));
		}
	}
	return tokens.filter((token) => token.length > 0).map((token) => token.toLowerCase());
}

// The sidebar reuses the nav list: both locales read the docs in the same
// order, and one source keeps the two menus from drifting apart.
const zhNav = [
	{ text: "首页", link: "/" },
	{ text: "CLI 参考", link: "/CLI" },
	{ text: "架构", link: "/Architecture" },
	{ text: "Capture", link: "/Capture" },
	{ text: "Daemon", link: "/Daemon" },
	{ text: "Auth", link: "/Auth" },
];

const enNav = [
	{ text: "Home", link: "/en/" },
	{ text: "CLI Reference", link: "/en/CLI" },
	{ text: "Architecture", link: "/en/Architecture" },
	{ text: "Capture", link: "/en/Capture" },
	{ text: "Daemon", link: "/en/Daemon" },
	{ text: "Auth", link: "/en/Auth" },
];

export default defineConfig({
	title: "WebSculpt",
	lang: "zh-CN",
	cleanUrls: true,
	lastUpdated: true,
	locales: {
		root: {
			label: "中文",
			lang: "zh-CN",
			description: "一套自进化的 Browser Use Harness，以 CLI 程序性记忆为核心。",
			themeConfig: {
				nav: zhNav,
				sidebar: [{ text: "文档", items: zhNav }],
				outline: { level: [2, 3], label: "本页目录" },
				docFooter: { prev: "上一页", next: "下一页" },
				lastUpdated: { text: "最后更新于" },
				darkModeSwitchLabel: "外观",
				sidebarMenuLabel: "文档",
				returnToTopLabel: "回到顶部",
				langMenuLabel: "切换语言",
			},
		},
		en: {
			label: "English",
			lang: "en-US",
			link: "/en/",
			description: "A self-evolving browser-use harness built on CLI procedural memory.",
			themeConfig: {
				nav: enNav,
				sidebar: [{ text: "Documentation", items: enNav }],
				outline: { level: [2, 3], label: "On this page" },
				docFooter: { prev: "Previous page", next: "Next page" },
				lastUpdated: { text: "Last updated" },
				darkModeSwitchLabel: "Appearance",
				sidebarMenuLabel: "Menu",
				returnToTopLabel: "Return to top",
				langMenuLabel: "Change language",
			},
		},
	},
	themeConfig: {
		search: {
			provider: "local",
			options: {
				miniSearch: {
					options: { tokenize: tokenizeForSearch },
				},
			},
		},
	},
	vite: {
		server: {
			// Bind IPv4 loopback explicitly so Windows browsers (and proxies) resolving
			// localhost to 127.0.0.1 don't hit connection refused when Node defaults to ::1.
			host: "127.0.0.1",
		},
	},
});
