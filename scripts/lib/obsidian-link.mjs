// Obsidian leaves percent-encoded URI punctuation such as %2C intact.
// Keep that punctuation literal, while escaping Markdown and URI delimiters.
export function encodeObsidianLinkComponent(value) {
  return encodeURI(value).replace(/[()#?]/g, character => '%' + character.charCodeAt(0).toString(16).toUpperCase());
}
