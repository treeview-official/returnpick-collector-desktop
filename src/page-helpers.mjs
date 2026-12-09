export const helpers = {
  async inspect({ locator }) {
    return locator.evaluateAll(nodes => {
      const node = nodes[0]; if (!node) return '';
      const rect = node.getBoundingClientRect();
      const scroll = node === document.documentElement ? document.scrollingElement : node;
      const client = node === document.documentElement ? window.innerHeight : node.clientHeight;
      return `Box: x=${rect.x} y=${rect.y} w=${rect.width} h=${rect.height}\nScroll Y: size=${scroll.scrollHeight} client=${client} overflowing=${scroll.scrollHeight > client} top=${scroll.scrollTop}`;
    });
  },
  async snapshot({ page, locator }) {
    return (locator || page.locator('body')).evaluateAll(nodes => nodes.map(node => node.innerText?.slice(0, 500) || '').join('\n'));
  },
  async getLatestLogs({ page }) { return page.logs?.slice(-3) || []; },
  async waitForPageLoad() { /* loadURL waits for did-finish-load. Engines pause again before capture. */ }
};
