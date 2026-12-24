import { TextEncoder, TextDecoder } from 'util';
import { webcrypto } from 'crypto';

// jsdom doesn't include TextEncoder/TextDecoder
global.TextEncoder = TextEncoder;
global.TextDecoder = TextDecoder as typeof global.TextDecoder;

// jsdom doesn't include crypto.subtle
Object.defineProperty(global, 'crypto', {
	value: webcrypto,
});

// Obsidian's global DOM helpers, as far as the plugin uses them outside Settings.
Object.assign(global, {
	createEl: (tag: string, o: { text?: string; href?: string } = {}): HTMLElement => {
		const el = document.createElement(tag);
		if (o.text !== undefined) { el.textContent = o.text; }
		if (o.href !== undefined) { el.setAttribute('href', o.href); }
		return el;
	},
	createFragment: (fill?: (el: DocumentFragment) => void): DocumentFragment => {
		const fragment = document.createDocumentFragment();
		fill?.(fragment);
		return fragment;
	},
});
